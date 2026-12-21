'use strict';

const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { createRouter } = require('../security/asyncRouter');
const { requireOperator } = require('../auth');
const { audit } = require('../audit');
const { str } = require('../validation');
const { maskEmail } = require('../services/support');
const tools = require('../services/devTools');
const { sendBrandedEmail } = require('../notify');
const { previewEmails, forceScheme } = require('../services/emailPreviews');

/**
 * Developer test tools under Support (operator role only): send one fixed
 * test email, see the email/SMTP settings, and run read-only checks of the
 * database, media storage and configuration.
 *
 * What this can NOT do: read photos, albums, comments or any guardian data,
 * show a secret (only host, port and scheme of SMTP_URL; environment variable
 * NAMES, never values), or send a message that is not the fixed test text.
 *
 * Sending a test email needs a signed-in operator with two-step verification
 * (requireOperator), a CSRF token, and is limited to 5 per 15 minutes. It does
 * NOT ask for a fresh authenticator code: the message is fixed, goes to one
 * address, and changes nothing, unlike the account actions on the Support page.
 * The recipient is the operator's own address, or one other address that is
 * not any account on this site, so a guardian or member cannot be mailed.
 * Each send is audit-logged with a masked recipient.
 */
module.exports = function supportToolsRoutes(ctx) {
  const { store, config, notifier, media } = ctx;
  const router = createRouter();

  const perUser = (req) => `u:${(req.session && req.session.userId) || ipKeyGenerator(req.ip || '0.0.0.0')}`;
  // shortcut: in-process counters (the operator is one person on one instance);
  // use the Postgres limiter store if the app ever runs several instances.
  const limiter = (limit, message) =>
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      keyGenerator: perUser,
      message,
    });
  const pageLimiter = limiter(100, 'Too many Support requests. Please wait a few minutes.');
  const checkLimiter = limiter(20, 'Too many checks. Please wait a few minutes.');
  const sendLimiter = limiter(5, 'Test email limit reached (5 per 15 minutes). Please wait a few minutes.');

  function render(req, res, extra = {}, status = 200) {
    return res.status(status).render('support-tools', {
      title: 'Test tools',
      app: tools.appInfo({ config }),
      email: tools.emailStatus({ config, notifier }),
      previews: previewEmails({ appName: config.app.name }).map(({ id, label, subject, text }) => ({
        id,
        label,
        subject,
        text,
      })),
      env: tools.envSanity(process.env, config),
      ownEmail: maskEmail(req.user.email),
      result: null,
      verifyResult: null,
      checks: null,
      ...extra,
    });
  }

  router.get('/support/tools', pageLimiter, requireOperator, (req, res) => render(req, res));

  // One sample email as an iframe document. GET only, fixed sample data, no store access, nothing sent.
  // The page's CSP forbids inline styles, which an email needs, so these documents get their own
  // narrow policy: no scripts, no network, inline styles only, framed by this site only, and
  // sandboxed again here in case the iframe attribute is ever dropped.
  router.get('/support/tools/email-preview/:id/:scheme', pageLimiter, requireOperator, (req, res) => {
    const item = previewEmails({ appName: config.app.name }).find((p) => p.id === req.params.id);
    if (!item || !['light', 'dark'].includes(req.params.scheme)) {
      return res.status(404).type('text/plain').send('Not found');
    }
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox"
    );
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    return res.type('html').send(forceScheme(item.html, req.params.scheme));
  });

  router.post('/support/tools/email/test', sendLimiter, requireOperator, async (req, res) => {
    const operator = req.user;
    const typed = str(req.body.recipient, { field: 'recipient', max: 300 });
    const own = !typed || typed.toLowerCase() === String(operator.email).toLowerCase();
    const to = own ? String(operator.email).toLowerCase() : tools.parseSingleAddress(typed);
    const fail = (message) => render(req, res, { result: { ok: false, message } }, 400);

    if (!to) {
      return fail('Enter one valid email address, or leave it blank to use your own.');
    }
    if (!own) {
      const users = await store.listUsers();
      if (users.some((u) => String(u.email).toLowerCase() === to)) {
        return fail('That address belongs to an account on this site. Test mail goes only to you or to an outside address.');
      }
    }
    if (!notifier.emailAvailable()) {
      return fail('Email is not set up on this server, so nothing was sent. See the settings below.');
    }

    let outcome;
    try {
      await sendBrandedEmail(notifier, { to, subject: tools.TEST_EMAIL.subject, text: tools.TEST_EMAIL.text });
      outcome = { ok: true, message: `Sent to ${maskEmail(to)}. Check that inbox (and spam).` };
    } catch (err) {
      outcome = { ok: false, message: `Sending failed: ${tools.describeSendError(err)}` };
    }
    await audit(store, req, 'support.test_email', {
      details: { recipient: maskEmail(to), own, ok: outcome.ok },
    });
    return render(req, res, { result: outcome }, outcome.ok ? 200 : 502);
  });

  router.post('/support/tools/email/verify', checkLimiter, requireOperator, async (req, res) => {
    const before = Date.now();
    const state = await notifier.verify();
    const verifyResult = {
      state,
      ms: Date.now() - before,
      message:
        state === 'ok'
          ? 'The mail server accepted the connection and sign-in.'
          : state === 'not_configured'
            ? 'Nothing to verify: the transport is not smtp.'
            : 'The connection check failed. The reason is in the server log (addresses masked).',
    };
    await audit(store, req, 'support.email_verified', { details: { state } });
    return render(req, res, { verifyResult });
  });

  router.post('/support/tools/checks', checkLimiter, requireOperator, async (req, res) => {
    const checks = { database: await tools.databaseCheck({ store }), media: await tools.mediaCheck({ media }) };
    return render(req, res, { checks });
  });

  return router;
};
