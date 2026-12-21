'use strict';

/**
 * Upload admission: a ROLLING window rate limit plus a concurrency limit, per
 * person.
 *
 * This protects the server and the person's connection from overload. It is
 * not a cap on how many photos a person may store: the window slides, so a
 * slot frees up exactly `windowMs` after the upload that took it, and a long
 * queue simply drains at limit / window.
 *
 * Rolling, unlike a fixed window: there is no moment when the whole count
 * resets at once, so nobody can burst 2x the limit across a boundary, and the
 * wait quoted to the browser (Retry-After) is exact: when the oldest counted
 * upload leaves the window.
 *
 * shortcut: state is in this process's memory (like the app's single-container
 * deploy). A restart forgets recent uploads, which only ever loosens the limit
 * for one window. Move the timestamps into the shared limiter store before
 * running more than one app instance.
 */
function createUploadGate({ limit, windowMs, concurrency, now = Date.now }) {
  const hits = new Map(); // key -> ascending timestamps of counted uploads
  const inFlight = new Map(); // key -> uploads being processed right now
  const SWEEP_AT = 1000;

  function prune(key, t) {
    const list = hits.get(key);
    if (!list) {
      return [];
    }
    let i = 0;
    while (i < list.length && list[i] <= t - windowMs) {
      i += 1;
    }
    if (i > 0) {
      list.splice(0, i);
    }
    if (list.length === 0) {
      hits.delete(key);
    }
    return list;
  }

  function sweep(t) {
    if (hits.size > SWEEP_AT) {
      for (const key of [...hits.keys()]) {
        prune(key, t);
      }
    }
  }

  /** What is left right now. Never counts anything. */
  function allowance(key) {
    const t = now();
    const list = prune(key, t);
    return {
      limit,
      used: list.length,
      remaining: Math.max(0, limit - list.length),
      // When the next slot frees up (null while nothing is counted).
      resetTime: list.length ? new Date(list[0] + windowMs).toISOString() : null,
      windowSeconds: Math.round(windowMs / 1000),
      concurrency,
      inFlight: inFlight.get(key) || 0,
    };
  }

  /**
   * Try to start one upload. On success returns { ok: true, release, refund }:
   * call release() when the upload is finished, or refund() instead for work
   * that cost nothing (a duplicate), which also gives the slot back.
   * On refusal returns { ok: false, code, retryAfterSeconds }.
   */
  function admit(key) {
    const t = now();
    sweep(t);
    const list = prune(key, t);
    const running = inFlight.get(key) || 0;
    if (running >= concurrency) {
      return { ok: false, code: 'busy', retryAfterSeconds: 2 };
    }
    if (list.length >= limit) {
      return {
        ok: false,
        code: 'rate_limited',
        retryAfterSeconds: Math.max(1, Math.ceil((list[0] + windowMs - t) / 1000)),
      };
    }
    const stamp = t;
    const mine = hits.get(key) || [];
    mine.push(stamp);
    hits.set(key, mine);
    inFlight.set(key, running + 1);
    let finished = false;
    const done = (giveBack) => {
      if (finished) {
        return;
      }
      finished = true;
      const n = (inFlight.get(key) || 1) - 1;
      if (n <= 0) {
        inFlight.delete(key);
      } else {
        inFlight.set(key, n);
      }
      if (giveBack) {
        const live = hits.get(key);
        const at = live ? live.indexOf(stamp) : -1;
        if (at !== -1) {
          live.splice(at, 1);
          if (live.length === 0) {
            hits.delete(key);
          }
        }
      }
    };
    return { ok: true, release: () => done(false), refund: () => done(true) };
  }

  return { admit, allowance };
}

module.exports = { createUploadGate };
