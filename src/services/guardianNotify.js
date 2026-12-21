'use strict';

const crypto = require('node:crypto');
const { deriveKey, sealText, openText } = require('../security/secretBox');
const { logger } = require('../logger');
const { KINDS, parseChannelUrl, maskUrl, buildRequest, createSender } = require('./notifyChannels');

/**
 * Per-guardian notification settings and the one dispatcher every guardian
 * alert goes through.
 *
 * Stored on the guardian's own user document as `notifyChannels`:
 *   { email: { approval, decision, security, activity },
 *     channels: [{ id, kind, label, sealed, mask, events, createdAt }] }
 * and, separately, `notifyStatus`: { [channelId]: { lastStatus, lastAt, lastReason } }
 * (written by background deliveries, so it never overwrites the settings).
 * `sealed` is the webhook URL encrypted with the app key (AES-256-GCM, bound
 * to the user and channel id). The plain URL exists only in memory while a
 * message is sent. No migration: user documents are schemaless.
 */

/** What a guardian can switch per destination. Defaults favour safety. */
const EVENTS = {
  approval: { label: 'Needs my approval', hint: 'The other guardian asked for a change, or a member sent in a photo.' },
  decision: { label: 'My request was decided', hint: 'The other guardian approved, declined or cancelled a request.' },
  security: { label: 'Security and account events', hint: 'New devices, lockouts, resets, removals, exports, support actions.' },
  activity: { label: 'Everyday activity', hint: 'Invite codes used, reported comments, the daily download summary.' },
};
const EVENT_KEYS = Object.keys(EVENTS);

const MAX_CHANNELS = 6;
const MAX_LABEL = 40;

const CHANNEL_DEFAULT_EVENTS = { approval: true, decision: true, security: true, activity: false };
const EMAIL_DEFAULT_EVENTS = { approval: true, decision: true, security: true, activity: true };

const eventsFrom = (value, defaults) =>
  Object.fromEntries(EVENT_KEYS.map((k) => [k, value && typeof value[k] === 'boolean' ? value[k] : defaults[k]]));

/** A complete, well-formed settings object from whatever is stored (or nothing). */
function normalizePrefs(stored) {
  const channels = Array.isArray(stored && stored.channels) ? stored.channels : [];
  return {
    email: eventsFrom(stored && stored.email, EMAIL_DEFAULT_EVENTS),
    channels: channels
      .filter((c) => c && c.id && c.sealed && Object.prototype.hasOwnProperty.call(KINDS, c.kind))
      .slice(0, MAX_CHANNELS)
      .map((c) => ({
        id: String(c.id),
        kind: c.kind,
        label: String(c.label || '').slice(0, MAX_LABEL),
        sealed: c.sealed,
        mask: String(c.mask || ''),
        events: eventsFrom(c.events, CHANNEL_DEFAULT_EVENTS),
        createdAt: c.createdAt || null,
      })),
  };
}

/** What the settings page may see: never the sealed value or the URL. */
function publicView(user) {
  const prefs = normalizePrefs(user && user.notifyChannels);
  const status = (user && user.notifyStatus) || {};
  return {
    email: prefs.email,
    // Explicit fields: the sealed value never leaves this module.
    channels: prefs.channels.map((c) => ({
      id: c.id,
      kind: c.kind,
      label: c.label,
      mask: c.mask,
      events: c.events,
      createdAt: c.createdAt,
      lastStatus: (status[c.id] && status[c.id].lastStatus) || null,
      lastReason: (status[c.id] && status[c.id].lastReason) || null,
    })),    canAdd: prefs.channels.length < MAX_CHANNELS,
  };
}

/** Sliding-window limiter, per key, in this process. shortcut: resets on restart, fine for one instance. */
function createWindowLimiter({ max, windowMs, now = Date.now }) {
  const hits = new Map();
  return function allow(key) {
    const t = now();
    const recent = (hits.get(key) || []).filter((at) => t - at < windowMs);
    if (recent.length >= max) {
      hits.set(key, recent);
      return false;
    }
    recent.push(t);
    hits.set(key, recent);
    return true;
  };
}

function createGuardianNotifier({
  encryptionKey,
  sender = createSender(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
} = {}) {
  const kek = deriveKey(encryptionKey);
  const aad = (userId, channelId) => `notify:${userId}:${channelId}`;
  const allowSend = createWindowLimiter({ max: 20, windowMs: 60 * 60 * 1000, now });
  const allowTest = createWindowLimiter({ max: 5, windowMs: 10 * 60 * 1000, now });
  const pending = new Set();

  /** Run work after the caller's request has finished; tracked so tests and shutdown can wait. */
  function background(work) {
    const p = Promise.resolve()
      .then(work)
      .catch((err) => logger.warn({ err: { message: err && err.message } }, 'guardian channel dispatch failed'))
      .finally(() => pending.delete(p));
    pending.add(p);
    return p;
  }

  const idle = async () => {
    while (pending.size) {
      await Promise.all([...pending]);
    }
  };

  /** Send one message to one channel. Returns { ok, reason }. Never throws, never logs the URL. */
  async function sendToChannel(userId, channel, message, { attempts = 3 } = {}) {
    let url;
    try {
      url = openText(kek, channel.sealed, aad(userId, channel.id));
    } catch {
      return { ok: false, reason: 'unreadable' };
    }
    const request = buildRequest(channel.kind, url, message);
    let result = { ok: false, reason: 'not_sent' };
    for (let i = 0; i < attempts; i += 1) {
      if (i > 0) {
        await sleep(i === 1 ? 500 : 2000);
      }
      result = await sender(request);
      const retryable = !result.ok && (!result.status || result.status === 429 || result.status >= 500);
      if (result.ok || !retryable || result.reason === 'blocked_address') {
        break;
      }
    }
    return { ok: Boolean(result.ok), reason: result.ok ? null : result.reason || 'failed' };
  }

  /**
   * Remember the last outcome per channel, writing only when it changed. This
   * touches only `notifyStatus`, never the settings, so a channel removed or
   * an event switched off meanwhile is not undone. shortcut: two deliveries
   * finishing at the same instant can drop one status line; it self-corrects
   * on the next delivery.
   */
  async function recordResults(store, userId, results) {
    const fresh = await store.findUserById(userId);
    if (!fresh) {
      return;
    }
    const live = new Set(normalizePrefs(fresh.notifyChannels).channels.map((c) => c.id));
    const status = { ...(fresh.notifyStatus || {}) };
    let changed = false;
    for (const { id, ok, reason } of results) {
      const next = ok ? 'ok' : 'failed';
      const prev = status[id];
      if (live.has(id) && (!prev || prev.lastStatus !== next || prev.lastReason !== (reason || null))) {
        status[id] = { lastStatus: next, lastAt: new Date(now()).toISOString(), lastReason: reason || null };
        changed = true;
      }
    }
    if (changed) {
      await store.updateUser(userId, { notifyStatus: status });
    }
  }

  /**
   * Deliver one guardian alert to one guardian.
   *   message   { subject, text, url }  (url: this site's admin page)
   *   sendEmail () => Promise           the existing branded email send
   * Email goes first and is awaited (as before). Chat channels run in the
   * background with bounded retries. For 'approval' alerts, email is the
   * fallback: it is sent if the guardian turned it off but every chosen
   * channel failed, and always when no channel is chosen.
   */
  async function dispatch(store, guardian, event, message, sendEmail) {
    const prefs = normalizePrefs(guardian.notifyChannels);
    const targets = prefs.channels.filter((c) => c.events[event]);
    const critical = event === 'approval';
    const emailWanted = prefs.email[event] || (critical && targets.length === 0);

    if (targets.length) {
      background(async () => {
        const results = await Promise.all(
          targets.map(async (c) => {
            if (!allowSend(`send:${c.id}`)) {
              logger.warn({ channel: c.kind, channelId: c.id }, 'guardian channel rate limited');
              return { id: c.id, ok: false, reason: 'rate_limited' };
            }
            const r = await sendToChannel(guardian.id, c, message);
            if (!r.ok) {
              logger.warn({ channel: c.kind, channelId: c.id, reason: r.reason }, 'guardian channel delivery failed');
            }
            return { id: c.id, ...r };
          })
        );
        // Bookkeeping must never block the fallback email.
        await recordResults(store, guardian.id, results).catch((err) =>
          logger.warn({ err: { message: err && err.message } }, 'guardian channel status not saved')
        );
        if (critical && !emailWanted && results.every((r) => !r.ok)) {
          await sendEmail();
        }
      });
    }
    if (emailWanted) {
      await sendEmail();
    }
  }

  /** Validate and store a new channel. Returns { ok, channel | error }. */
  async function addChannel(store, user, { kind, url, label }) {
    const prefs = normalizePrefs(user.notifyChannels);
    if (prefs.channels.length >= MAX_CHANNELS) {
      return { ok: false, error: `You can have up to ${MAX_CHANNELS} channels. Remove one first.` };
    }
    const parsed = parseChannelUrl(kind, url);
    if (!parsed.ok) {
      return parsed;
    }
    const id = crypto.randomBytes(8).toString('hex');
    const channel = {
      id,
      kind,
      // eslint-disable-next-line no-control-regex
      label: String(label || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_LABEL),
      sealed: sealText(kek, parsed.url, aad(user.id, id)),
      mask: maskUrl(parsed.url),
      events: { ...CHANNEL_DEFAULT_EVENTS },
      createdAt: new Date(now()).toISOString(),
    };
    prefs.channels.push(channel);
    await store.updateUser(user.id, { notifyChannels: prefs });
    return { ok: true, channel: { id, kind, label: channel.label, mask: channel.mask } };
  }

  async function removeChannel(store, user, channelId) {
    const prefs = normalizePrefs(user.notifyChannels);
    const found = prefs.channels.find((c) => c.id === channelId);
    if (!found) {
      return null;
    }
    prefs.channels = prefs.channels.filter((c) => c.id !== channelId);
    const { [found.id]: dropped, ...status } = user.notifyStatus || {}; // eslint-disable-line no-unused-vars
    await store.updateUser(user.id, { notifyChannels: prefs, notifyStatus: status });
    return { id: found.id, kind: found.kind };
  }

  /** Save the on/off grid. `grid` is { email: {event:bool}, channels: { id: {event:bool} } }. */
  async function saveEvents(store, user, grid) {
    const prefs = normalizePrefs(user.notifyChannels);
    const pick = (src) => Object.fromEntries(EVENT_KEYS.map((k) => [k, Boolean(src && src[k])]));
    prefs.email = pick(grid && grid.email);
    for (const c of prefs.channels) {
      c.events = pick(grid && grid.channels && grid.channels[c.id]);
    }
    await store.updateUser(user.id, { notifyChannels: prefs });
  }

  /** Send a test message to one of the guardian's own channels. */
  async function testChannel(store, user, channelId, message) {
    const channel = normalizePrefs(user.notifyChannels).channels.find((c) => c.id === channelId);
    if (!channel) {
      return null;
    }
    if (!allowTest(`test:${user.id}`)) {
      return { ok: false, reason: 'rate_limited', kind: channel.kind };
    }
    const r = await sendToChannel(user.id, channel, message, { attempts: 1 });
    await recordResults(store, user.id, [{ id: channel.id, ...r }]).catch(() => {});
    return { ...r, kind: channel.kind };
  }

  return { dispatch, addChannel, removeChannel, saveEvents, testChannel, idle };
}

module.exports = {
  EVENTS,
  EVENT_KEYS,
  MAX_CHANNELS,
  MAX_LABEL,
  normalizePrefs,
  publicView,
  createGuardianNotifier,
};
