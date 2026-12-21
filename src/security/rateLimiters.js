'use strict';

const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const config = require('../config');
const { createUploadGate } = require('./uploadGate');

/**
 * Rate limiters, created per app instance so state never leaks between apps
 * (or tests). In development the limiter state lives in memory at zero cost;
 * when DATABASE_URL is set a shared Postgres-backed store is used so limits
 * hold across multiple instances. Safe boot refuses production on memory.
 *
 * Keys:
 *   - login: IP + identity, plus a separate account-wide lockout (authLockout)
 *     so rotating IPs does not reset the counter for one account.
 *   - register / access codes: IP ONLY. Keying on the submitted email would
 *     let a guesser get a fresh bucket per made-up email.
 */

function identityOf(req) {
  const raw = req.body && (req.body.email || req.body.username);
  return String(raw || '').trim().toLowerCase();
}

function ipKey(req) {
  return ipKeyGenerator(req.ip || '0.0.0.0');
}

const INVITE_EMAILS_PER_HOUR = 10;

// One key function for the upload gate AND the allowance read, so the number
// shown to a person is always the number the gate counts against.
function uploadKey(req) {
  return `u:${(req.session && req.session.userId) || ipKey(req)}`;
}

function createRateLimiters({ storeFactory, uploads = config.uploads, now } = {}) {
  const uploadGate = createUploadGate({
    limit: uploads.rateLimit,
    windowMs: uploads.rateWindowSeconds * 1000,
    concurrency: uploads.concurrency,
    now,
  });
  const make = (name, opts) =>
    rateLimit({
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      ...(storeFactory ? { store: storeFactory(name) } : {}),
      handler: (req, res, _next, options) => {
        res.status(options.statusCode);
        // fetch()/XHR callers (the bulk uploader) get a code they can map.
        if (req.accepts(['html', 'json']) === 'json') {
          return res.json({ ok: false, error: { code: 'rate_limited', message: options.message } });
        }
        if (req.accepts('html')) {
          return res.render('error', {
            title: 'Slow down',
            message: options.message,
          });
        }
        return res.send(options.message);
      },
      ...opts,
    });

  // Rolling-window + concurrency admission for photo uploads (see uploadGate).
  // Answers 429 with Retry-After, so the browser queue can wait and go on.
  // A request that turns out to be a duplicate calls req.uploadSlot.refund().
  const uploadLimiter = (req, res, next) => {
    const slot = uploadGate.admit(uploadKey(req));
    if (!slot.ok) {
      const message =
        slot.code === 'busy'
          ? 'Other photos are still being saved. This one will start in a moment.'
          : 'You are adding photos quickly. This one will start automatically in a little while.';
      res.status(429).set('Retry-After', String(slot.retryAfterSeconds));
      if (req.accepts(['html', 'json']) === 'json') {
        return res.json({ ok: false, error: { code: slot.code, message, retryAfter: slot.retryAfterSeconds } });
      }
      return res.render('error', { title: 'Slow down', message });
    }
    req.uploadSlot = slot;
    res.on('close', slot.release);
    return next();
  };

  // "Which of these are already on the site?" Cheap, but each call can carry
  // many hashes, so it has its own per-person ceiling.
  const hashCheckLimiter = make('hash-check', {
    windowMs: 10 * 60 * 1000,
    limit: 30,
    keyGenerator: uploadKey,
    message: 'Too many checks just now. Please wait a moment.',
  });

  return {
    loginLimiter: make('login', {
      windowMs: 15 * 60 * 1000,
      limit: 20,
      keyGenerator: (req) => `${ipKey(req)}:${identityOf(req)}`,
      message: 'Too many sign-in attempts. Please wait a few minutes and try again.',
    }),
    // Per-IP ceiling on sign-in regardless of identity (credential stuffing).
    loginIpLimiter: make('login-ip', {
      windowMs: 15 * 60 * 1000,
      limit: 60,
      keyGenerator: ipKey,
      message: 'Too many sign-in attempts from this network. Please wait and try again.',
    }),
    registerLimiter: make('register', {
      windowMs: 30 * 60 * 1000,
      limit: 10,
      keyGenerator: ipKey,
      message: 'Too many registration attempts. Please wait and try again.',
    }),
    accessCodeLimiter: make('access-code', {
      windowMs: 60 * 60 * 1000,
      limit: 15,
      keyGenerator: ipKey,
      message: 'Too many access-code attempts. Please wait and try again.',
    }),
    // Authenticated write actions: comments and reactions (anti-harassment).
    commentLimiter: make('comment', {
      windowMs: 10 * 60 * 1000,
      limit: 30,
      keyGenerator: (req) => `u:${(req.session && req.session.userId) || ipKey(req)}`,
      message: 'You are posting very quickly. Please wait a few minutes.',
    }),
    uploadLimiter,
    hashCheckLimiter,
    // Reads (never counts) what this person has left, from the same gate and
    // key that enforce the limit.
    uploadAllowance: async (req) => uploadGate.allowance(uploadKey(req)),
    reauthLimiter: make('reauth', {
      windowMs: 15 * 60 * 1000,
      limit: 10,
      keyGenerator: (req) => `u:${(req.session && req.session.userId) || ipKey(req)}`,
      message: 'Too many confirmation attempts. Please wait and try again.',
    }),
    // Family settings saves (e.g. the time zone), per guardian. Generous for
    // a person, a ceiling for a script.
    settingsLimiter: make('settings', {
      windowMs: 15 * 60 * 1000,
      limit: 30,
      keyGenerator: (req) => `u:${(req.session && req.session.userId) || ipKey(req)}`,
      message: 'You have changed settings a lot just now. Please wait a few minutes and try again.',
    }),
    // "Show" on a masked invitee email, per guardian. Generous for a person
    // checking a list, a ceiling for a script harvesting addresses.
    revealEmailLimiter: make('reveal-email', {
      windowMs: 15 * 60 * 1000,
      limit: 30,
      keyGenerator: (req) => `u:${(req.session && req.session.userId) || ipKey(req)}`,
      message: 'You have shown a lot of email addresses just now. Please wait a few minutes and try again.',
    }),
    // Invite codes sent by email, per guardian (counted when the guardian
    // asks, including requests still waiting for approval).
    inviteEmailLimiter: make('invite-email', {
      windowMs: 60 * 60 * 1000,
      limit: INVITE_EMAILS_PER_HOUR,
      keyGenerator: (req) => `u:${(req.session && req.session.userId) || ipKey(req)}`,
      message: 'You have sent a lot of invite emails just now. Please wait an hour and try again.',
    }),
  };
}

module.exports = { createRateLimiters, INVITE_EMAILS_PER_HOUR };
