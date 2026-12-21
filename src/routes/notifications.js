'use strict';

const { createRouter } = require('../security/asyncRouter');
const { requireParentPage, requireParent } = require('../auth');
const { audit } = require('../audit');
const { str } = require('../validation');
const { KINDS } = require('../services/notifyChannels');
const { EVENTS, EVENT_KEYS, publicView } = require('../services/guardianNotify');
const { sendBrandedEmail } = require('../notify');

/**
 * Guardian notification settings (Settings, Notifications).
 *
 * Each guardian manages only their OWN channels: every handler reads and
 * writes `req.user` (reloaded from the store on each request), and a channel
 * id is looked up inside that guardian's own list, so another guardian's id
 * is simply "not found". Webhook URLs are secrets: they are sealed at rest,
 * never rendered back (only a masked form), and never put in audit details.
 * Adding or removing a channel needs a fresh password check (a hijacked
 * session must not redirect alerts) and emails the guardian.
 */
module.exports = function notificationRoutes(ctx) {
  const { store, config, notifier, limiters, requireStepUp } = ctx;
  const router = createRouter();
  const channels = notifier.channels;

  const back = (res) => res.redirect('/settings/notifications');

  router.get('/settings/notifications', requireParentPage, (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.render('notifications', {
      title: 'Notifications',
      prefs: publicView(req.user),
      accountEmail: req.user.email,
      kinds: KINDS,
      events: EVENTS,
      eventKeys: EVENT_KEYS,
      emailAvailable: notifier.emailAvailable(),
    });
  });

  router.post('/settings/notifications/channels', requireParent, limiters.settingsLimiter, requireStepUp, async (req, res) => {
    const outcome = await channels.addChannel(store, req.user, {
      kind: str(req.body.kind, { field: 'kind', max: 20 }),
      url: str(req.body.url, { field: 'url', max: 1000 }),
      label: str(req.body.label, { field: 'label', max: 100 }),
    });
    if (!outcome.ok) {
      req.flash('error', outcome.error);
      return back(res);
    }
    const { id, kind } = outcome.channel;
    await audit(store, req, 'notify.channel_added', {
      targetType: 'user',
      targetId: req.user.id,
      details: { kind, channelId: id },
    });
    await notifier.notifyUser(req.user, {
      subject: 'A notification channel was added',
      text:
        `A ${KINDS[kind].label} channel was added to your guardian notifications. ` +
        'If you did not do this, sign in and remove it under Settings, Notifications, then change your password.',
    });
    req.flash('success', `${KINDS[kind].label} added. Use "Send test" to check it works.`);
    return back(res);
  });

  router.post('/settings/notifications/channels/:id/delete', requireParent, limiters.settingsLimiter, requireStepUp, async (req, res) => {
    const removed = await channels.removeChannel(store, req.user, str(req.params.id, { field: 'id', max: 40 }));
    if (!removed) {
      req.flash('error', 'That channel was not found.');
      return back(res);
    }
    await audit(store, req, 'notify.channel_removed', {
      targetType: 'user',
      targetId: req.user.id,
      details: { kind: removed.kind, channelId: removed.id },
    });
    await notifier.notifyUser(req.user, {
      subject: 'A notification channel was removed',
      text: `A ${KINDS[removed.kind].label} channel was removed from your guardian notifications.`,
    });
    req.flash('success', 'Channel removed.');
    return back(res);
  });

  router.post('/settings/notifications/events', requireParent, limiters.settingsLimiter, requireStepUp, async (req, res) => {
    const body = req.body || {};
    const on = (name) => str(body[name], { field: name, max: 4 }) === 'on';
    const grid = { email: {}, channels: {} };
    for (const e of EVENT_KEYS) {
      grid.email[e] = on(`email_${e}`);
    }
    for (const c of publicView(req.user).channels) {
      grid.channels[c.id] = Object.fromEntries(EVENT_KEYS.map((e) => [e, on(`ch_${c.id}_${e}`)]));
    }
    await channels.saveEvents(store, req.user, grid);
    await audit(store, req, 'notify.prefs_changed', { targetType: 'user', targetId: req.user.id });
    req.flash('success', 'Notification choices saved.');
    return back(res);
  });

  router.post('/settings/notifications/channels/:id/test', requireParent, limiters.settingsLimiter, async (req, res) => {
    const result = await channels.testChannel(store, req.user, str(req.params.id, { field: 'id', max: 40 }), {
      title: `${config.app.name}: test notification`,
      text: 'This is a test. Guardian alerts will arrive in this channel.',
      url: `${config.publicOrigin}/admin`,
    });
    if (!result) {
      req.flash('error', 'That channel was not found.');
      return back(res);
    }
    await audit(store, req, 'notify.channel_tested', {
      targetType: 'user',
      targetId: req.user.id,
      details: { kind: result.kind, ok: result.ok },
    });
    if (result.ok) {
      req.flash('success', `Test sent to ${KINDS[result.kind].label}. Check that it arrived.`);
    } else if (result.reason === 'rate_limited') {
      req.flash('error', 'Too many tests just now. Wait a few minutes and try again.');
    } else {
      req.flash('error', `The test to ${KINDS[result.kind].label} failed (${result.reason}). Check the address and try again.`);
    }
    return back(res);
  });

  router.post('/settings/notifications/email/test', requireParent, limiters.settingsLimiter, async (req, res) => {
    if (!notifier.emailAvailable()) {
      req.flash('error', 'Email is not set up on this site.');
      return back(res);
    }
    try {
      await sendBrandedEmail(notifier, {
        to: req.user.email,
        subject: `${config.app.name}: test notification`,
        text: 'This is a test. Guardian alerts will arrive by email.',
      });
      await audit(store, req, 'notify.channel_tested', {
        targetType: 'user',
        targetId: req.user.id,
        details: { kind: 'email', ok: true },
      });
      req.flash('success', 'Test email sent to your address.');
    } catch {
      req.flash('error', 'The test email could not be sent.');
    }
    return back(res);
  });

  return router;
};
