'use strict';

const { buildInviteEmail } = require('./inviteEmail');
const { buildNoticeEmail } = require('../notify');
const { buildAlert } = require('../../scripts/send-alert');
const { TEST_EMAIL } = require('./devTools');
const { renderEmail } = require('./emailLayout');

/**
 * Sample emails for Support > Test tools > Email previews.
 *
 * Everything here is fixed text: invented names, example.org addresses, a
 * made-up code and fixed dates. Nothing is read from the store, nothing is
 * sent, and no real code or address can appear. Each entry is built by the
 * same function the live message uses, so a preview cannot drift from what
 * people receive; only the wording of the sample notices is copied.
 */

const SAMPLE_ORIGIN = 'https://photos.example.org';
const NOW = Date.parse('2030-01-12T17:00:00Z');

function previewEmails({ appName = 'Cubhouse' } = {}) {
  const notice = (subject, text, adminLink = false) =>
    buildNoticeEmail({ appName, origin: SAMPLE_ORIGIN, subject, text, adminLink });
  const invite = buildInviteEmail({
    appName,
    origin: SAMPLE_ORIGIN,
    code: 'SAMPLE-AAAA-BBBB-CCCC',
    inviterName: 'Sample Guardian',
    firstName: 'Grandpa',
    expiresAt: '2030-01-15T17:00:00Z',
    timeZone: 'America/New_York',
    now: NOW,
  });
  // The unit names the systemd OnFailure= alerts carry (deploy/systemd/).
  const alert = buildAlert('family-photos-backup.service', 'sample-host', appName);
  const check = buildAlert('family-photos-backup-check.service', 'sample-host', appName);
  const items = [
    { id: 'invite', label: 'Invite', subject: invite.subject, ...invite },
    {
      id: 'guardian-notice',
      label: 'Guardian notice',
      subject: `[${appName}] New sign-in on a new device`,
      ...notice(
        'New sign-in on a new device',
        'Sample Member signed in from a device we have not seen before.\n\n' +
          'If this was not them, open the admin page and check the audit trail.',
        true
      ),
    },
    {
      id: 'member-notice',
      label: 'Member notice',
      subject: `[${appName}] Your password was changed`,
      ...notice(
        'Your password was changed',
        'The password for your account was just changed.\n\n' +
          'If this was not you, tell a guardian right away.'
      ),
    },
    {
      id: 'support-member',
      label: 'Support action, to the member',
      subject: `[${appName}] The site's developer: unlock sign-in`,
      ...notice(
        "The site's developer: unlock sign-in",
        `The developer who runs ${appName} used the Support page to unlock sign-in on your account. ` +
          'The guardians were told and it is in the audit trail. ' +
          'If you did not ask for this, tell a guardian right away.'
      ),
    },
    {
      id: 'support-guardian',
      label: 'Support action, to the guardians',
      subject: `[${appName}] Support action: unlock sign-in`,
      ...notice(
        'Support action: unlock sign-in',
        "Sample Developer (the site's developer) used the Support page to unlock sign-in for Sample Member. " +
          'It is recorded in the audit trail.',
        true
      ),
    },
    {
      id: 'test-email',
      label: 'Test email',
      subject: TEST_EMAIL.subject,
      ...renderEmail({ appName, subject: TEST_EMAIL.subject, text: TEST_EMAIL.text }),
    },
    { id: 'alert-backup', label: 'Operator alert: backup failed', subject: alert.subject, ...alert },
    { id: 'alert-backup-check', label: "Operator alert: backup didn't run", subject: check.subject, ...check },
  ];
  return items.map(({ id, label, subject, html, text }) => ({ id, label, subject, html, text }));
}

/**
 * The HTML for one preview iframe, with the colour scheme forced so light and
 * dark can sit side by side without scripts: the dark rules are made to match
 * always (or never), instead of following the viewer's own setting.
 */
function forceScheme(html, scheme) {
  return html.replace(/@media \(prefers-color-scheme: dark\)/g, scheme === 'dark' ? '@media all' : '@media not all');
}

module.exports = { previewEmails, forceScheme };
