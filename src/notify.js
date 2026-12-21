'use strict';

const config = require('./config');
const { logger } = require('./logger');
const { renderEmail } = require('./services/emailLayout');
const { createGuardianNotifier } = require('./services/guardianNotify');

/**
 * Guardian notifications: new-device sign-ins, invite redemptions, lockouts,
 * governance requests, and a daily download digest.
 *
 * Transports:
 *   memory  - kept in an array (tests assert on it)
 *   console - one redacted log line per message (zero-cost development)
 *   smtp    - real email via nodemailer (production); the provider must be
 *             covered by a data processing agreement.
 *
 * Messages never contain photos, captions, or another member's email: they
 * say what happened and link back to the signed-in site for details.
 *
 * Guardian alerts also go to each guardian's own chat or push channels
 * (Discord, Slack, Teams, Google Chat, ntfy), chosen per event on their
 * Notifications page. Every guardian alert passes through notifyGuardians,
 * tagged with an event: 'approval' (needs a guardian), 'decision' (a request
 * was approved, declined or cancelled), 'security' (the default) or
 * 'activity' (everyday, lower priority). See src/services/guardianNotify.js.
 *
 * Delivery health: governance and security alerts depend on email, so a
 * broken SMTP setup must not be silent. `verify()` checks the connection
 * (at boot and every few hours), every send updates the state, and
 * `status()` feeds /readyz so an external uptime check sees it.
 */

/**
 * Wrap a plain notice in the shared layout (src/services/emailLayout.js).
 * Guardian notices get an "Open the admin page" button; nothing else is added.
 */
function buildNoticeEmail({ appName, origin, subject, text, adminLink = false }) {
  // A misconfigured origin must not drop a security notice: send it without the button.
  const url = `${origin}/admin`;
  const button = adminLink && /^https?:\/\/[^\s"'<>]+$/i.test(url) ? { label: 'Open the admin page', url } : null;
  return renderEmail({
    appName,
    subject,
    text,
    ...(button ? { button } : {}),
    footerNote: adminLink ? `Sent by ${appName} to its guardians.` : `Sent by ${appName}.`,
  });
}

/**
 * The simple way to send a new email: a recipient, a subject and the body
 * text (rules in src/services/emailLayout.js); the layout adds the rest.
 * Extras (button, codeBox, after) are optional. Throws on failure, like
 * notifier.sendEmail, and has no "[App]" subject prefix.
 */
async function sendBrandedEmail(notifier, { to, subject, text, ...extras }) {
  const mail = renderEmail({ appName: config.app.name, subject, text, ...extras });
  await notifier.sendEmail({ to, subject, text: mail.text, html: mail.html });
}

function createNotifier({ transport = config.notifications.transport, createTransport, channelSender, channelOptions } = {}) {
  const channels = createGuardianNotifier({
    encryptionKey: config.encryptionKey,
    ...(channelSender ? { sender: channelSender } : {}),
    ...(channelOptions || {}),
  });
  const sent = [];
  let mailer = null;
  const state = { email: transport === 'smtp' ? 'unknown' : 'not_configured', lastFailureAt: null };

  function getMailer() {
    if (!mailer) {
      // Lazy so development never needs the dependency configured.
      const make = createTransport || require('nodemailer').createTransport;
      mailer = make(config.notifications.smtpUrl);
    }
    return mailer;
  }

  function markFailed(err) {
    state.email = 'failing';
    state.lastFailureAt = new Date().toISOString();
    // SMTP errors often quote the recipient ("550 <x@y>: rejected"): mask it.
    const message = String(err && err.message)
      .replace(/[^\s<>@"']+@[^\s<>@"']+/g, '[address]')
      .slice(0, 200);
    logger.error({ err: { message } }, 'email delivery failing');
  }

  const appInfo = () => ({ appName: config.app.name, origin: config.publicOrigin });

  async function deliver(to, subject, text, html) {
    if (transport === 'memory') {
      sent.push({ to, subject, text, ...(html ? { html } : {}), at: new Date().toISOString() });
      return;
    }
    if (transport === 'smtp') {
      try {
        await getMailer().sendMail({ from: config.notifications.from, to, subject, text, ...(html ? { html } : {}) });
        state.email = 'ok';
      } catch (err) {
        markFailed(err);
        throw err;
      }
      return;
    }
    logger.info({ notify: { subject, recipients: Array.isArray(to) ? to.length : 1 } }, 'notification');
  }

  /** Check the SMTP connection and credentials. Never throws. */
  async function verify() {
    if (transport !== 'smtp') {
      return state.email;
    }
    try {
      await getMailer().verify();
      state.email = 'ok';
      logger.info('email delivery check passed');
    } catch (err) {
      markFailed(err);
    }
    return state.email;
  }

  function status() {
    return { ...state };
  }

  /**
   * Notify active guardians (parents): everyone except excludeUserId, or only
   * onlyUserId. `event` picks which of each guardian's destinations get it.
   * Failures are logged, not thrown.
   */
  async function notifyGuardians(store, { subject, text, excludeUserId, onlyUserId, event = 'security' } = {}) {
    try {
      const users = await store.listUsers();
      const guardians = users.filter(
        (u) =>
          u.role === 'parent' && !u.disabled && u.id !== excludeUserId && (!onlyUserId || u.id === onlyUserId)
      );
      const mail = buildNoticeEmail({ ...appInfo(), subject, text, adminLink: true });
      const adminUrl = `${config.publicOrigin}/admin`;
      await Promise.all(
        guardians.map((g) =>
          channels
            .dispatch(store, g, event, { title: subject, text, url: adminUrl }, () =>
              deliver(g.email, `[${config.app.name}] ${subject}`, mail.text, mail.html)
            )
            .catch((err) => logger.warn({ err: { message: err.message } }, 'guardian notification failed'))
        )
      );
    } catch (err) {
      logger.warn({ err: { message: err.message } }, 'guardian notification failed');
    }
  }

  async function notifyUser(user, { subject, text }) {
    try {
      if (user && user.email && !user.disabled) {
        const mail = buildNoticeEmail({ ...appInfo(), subject, text });
        await deliver(user.email, `[${config.app.name}] ${subject}`, mail.text, mail.html);
      }
    } catch (err) {
      logger.warn({ err: { message: err.message } }, 'user notification failed');
    }
  }

  /**
   * Whether mail actually leaves the server. The console transport only logs
   * a line, so anything that must reach a person (an invite code) is not
   * sent through it.
   */
  function emailAvailable() {
    return transport === 'memory' || (transport === 'smtp' && Boolean(config.notifications.smtpUrl));
  }

  /**
   * Send one message to someone who is not (yet) a member, e.g. an invite.
   * No "[App]" subject prefix. Throws on failure so the caller can report it.
   */
  async function sendEmail({ to, subject, text, html }) {
    if (!emailAvailable()) {
      throw new Error('email is not configured');
    }
    // Every message is branded: a caller that gives no HTML gets the layout built from its text.
    const mail = html ? { text, html } : renderEmail({ appName: config.app.name, subject, text });
    await deliver(to, subject, mail.text, mail.html);
  }

  /** Wait for background chat deliveries (tests, shutdown). */
  const idle = () => channels.idle();

  return { notifyGuardians, notifyUser, sendEmail, emailAvailable, verify, status, sent, channels, idle };
}

module.exports = { createNotifier, buildNoticeEmail, sendBrandedEmail };
