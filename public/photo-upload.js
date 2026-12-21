'use strict';

/*
 * Bulk photo upload for the "Add a photo" form on Home.
 *
 * Without JavaScript the form posts one photo and the server answers with a
 * flash message. With it, this script lets people pick or drag in many photos
 * and sends them one request per photo to the SAME route (so every auth, CSRF,
 * rate-limit and file check still runs per photo), asking for a JSON answer:
 * { ok, photo } or { ok: false, error: { code, message } }.
 *
 * The server limits uploads to keep the connection and server from being
 * overloaded (a rolling window plus a few at a time), not to cap how many
 * photos a person may keep. So nothing picked is ever dropped: photos that
 * cannot go yet wait in line here and start by themselves, honouring the
 * server's Retry-After.
 *
 * Before any upload, each photo is hashed (SHA-256, Web Crypto) and the server
 * says which the person already has, so duplicates are skipped up front. Every
 * photo gets a row with a plain-language state: Checking, Waiting, Starting,
 * Uploading n%, Saving, Added, Already on the site, or Failed with the reason
 * and a Retry button. When the batch ends, a grouped report lists what
 * happened to each. Files the server would refuse (too big, a video, an iPhone
 * HEIC) fail at once, before any bytes are sent.
 *
 * The logic below is plain functions so test/photoUploadClient.test.js can run
 * it in Node; mount() is the only part that touches the page. Previews use
 * object URLs, which never leave the browser and are released once shown. File
 * bytes are never stored; only the names of waiting photos go in sessionStorage.
 */
(function (factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (typeof document !== 'undefined') {
    api.mount(document);
  }
})(function () {
  var CONCURRENCY = 3;
  var ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/avif'];
  var ALLOWED_EXT = ['jpg', 'jpeg', 'png', 'webp', 'avif'];
  var HEIC_EXT = ['heic', 'heif'];
  var VIDEO_EXT = ['mov', 'mp4', 'm4v', 'avi', '3gp', 'webm', 'mkv'];
  // Codes after which sending more photos cannot work until the person acts.
  var STOP_CODES = ['signed_out', 'expired'];
  // Codes whose server message is already written for people; shown as is.
  var SERVER_WORDED = ['unreadable', 'unsupported_type', 'animated', 'too_many_pixels', 'processing_failed', 'bad_caption'];

  function extOf(name) {
    var m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
    return m ? m[1].toLowerCase() : '';
  }

  function formatBytes(n) {
    if (n >= 1024 * 1024) {
      return (n / (1024 * 1024)).toFixed(1) + ' MB';
    }
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }

  function plural(n, one, many) {
    return n + ' ' + (n === 1 ? one : many);
  }

  /** Checks a file the way the server will, so a bad one fails instantly. */
  function checkFile(file, maxBytes) {
    var type = String(file.type || '').toLowerCase();
    var ext = extOf(file.name);
    if (type.indexOf('video/') === 0 || VIDEO_EXT.indexOf(ext) !== -1) {
      return 'video';
    }
    if (type === 'image/heic' || type === 'image/heif' || HEIC_EXT.indexOf(ext) !== -1) {
      return 'heic';
    }
    if (!file.size) {
      return 'empty';
    }
    if (file.size > maxBytes) {
      return 'too_large';
    }
    // Some phones and computers send no type; fall back to the extension and
    // let the server's byte check decide.
    if (ALLOWED_TYPES.indexOf(type) !== -1 || (!type && ALLOWED_EXT.indexOf(ext) !== -1)) {
      return null;
    }
    return 'unsupported_type';
  }

  /** Plain-language reason for a failure code. */
  function messageFor(code, opts) {
    var o = opts || {};
    var mb = Math.round((o.maxBytes || 15 * 1024 * 1024) / (1024 * 1024));
    if (o.serverMessage && SERVER_WORDED.indexOf(code) !== -1) {
      return o.serverMessage;
    }
    switch (code) {
      case 'too_large':
        return 'Too big: over ' + mb + ' MB. Pick a smaller copy, or send it from your phone\'s share menu, which usually shrinks it.';
      case 'video':
        return 'This is a video. Only photos can be uploaded for now.';
      case 'heic':
        return 'This is an iPhone HEIC photo, which Cubhouse cannot read yet. On the iPhone, choose Settings, Camera, ' +
          'Formats, Most Compatible, or share the photo as a JPEG.';
      case 'empty':
        return 'This file is empty.';
      case 'unsupported_type':
        return 'Not a photo type Cubhouse accepts. Use JPEG, PNG, WebP, or AVIF.';
      case 'duplicate':
        return 'Already in this list, so it was skipped.';
      case 'network':
        return 'The connection dropped. Check your Wi-Fi or signal, then select Retry.';
      case 'rate_limited':
      case 'busy':
        return 'Waiting for the server to have room. This photo starts on its own.';
      case 'already_uploaded':
        return 'Already on the site, so it was skipped.';
      case 'signed_out':
        return 'You were signed out. Refresh the page, sign in, and add the photos that did not go through.';
      case 'expired':
        return 'This page expired. Refresh the page and add the photos that did not go through.';
      case 'cancelled':
        return 'Cancelled.';
      case 'server_error':
        return 'Something went wrong on our end. Select Retry. If it keeps failing, tell a guardian.';
      default:
        return o.serverMessage || 'This photo could not be uploaded. Select Retry, or try a different file.';
    }
  }

  // --- Upload allowance (how many more photos this person may add right now) ---
  // The server computes the number with the limiter that enforces it; this only
  // words it and caps what gets picked. The server still refuses extras.

  function resetPhrase(resetTime, now) {
    var ms = resetTime ? new Date(resetTime).getTime() - (now === undefined ? Date.now() : now) : NaN;
    if (!isFinite(ms) || ms <= 0) {
      return '';
    }
    var minutes = Math.ceil(ms / 60000);
    return minutes <= 1 ? 'in about a minute' : 'in about ' + minutes + ' minutes';
  }

  /** The line shown before picking. `a` is { remaining, limit, resetTime }. */
  function allowanceText(a, now) {
    var when = resetPhrase(a.resetTime, now);
    if (a.remaining <= 0) {
      return 'You have used the upload allowance for the moment. Photos you pick will wait in line and start on their own' +
        (when ? ', the next one ' + when + '.' : ' shortly.');
    }
    return 'You can add ' + plural(a.remaining, 'photo', 'photos') + ' right now. Any beyond that wait in line and ' +
      'start on their own.';
  }

  /** The standing explanation of the limits, shown beside the picker. */
  function limitsText(l) {
    var minutes = Math.max(1, Math.round((l.windowSeconds || 600) / 60));
    return 'Photos upload ' + (l.concurrency || CONCURRENCY) + ' at a time, up to ' + (l.rate || 60) + ' in any ' +
      (minutes === 1 ? 'minute' : minutes + ' minutes') + '. Pick as many as you like: larger selections queue ' +
      'automatically and nothing is left out.';
  }

  /** Map an HTTP answer (status + parsed JSON or null) to { ok, ... }. */
  function interpretResponse(status, json, redirectedToLogin, retryAfterHeader) {
    if (json && json.ok === true) {
      return { ok: true, duplicate: json.duplicate === true, photo: json.photo || null, sharing: json.sharing || null,
        message: json.message || '' };
    }
    var retryAfter = Number(retryAfterHeader) > 0 ? Number(retryAfterHeader) : 0;
    if (json && json.error && json.error.code) {
      return { ok: false, code: json.error.code, serverMessage: json.error.message || '',
        retryAfter: Number(json.error.retryAfter) > 0 ? Number(json.error.retryAfter) : retryAfter };
    }
    if (redirectedToLogin || status === 401) {
      return { ok: false, code: 'signed_out' };
    }
    if (status === 403) {
      return { ok: false, code: 'expired' };
    }
    if (status === 413) {
      return { ok: false, code: 'too_large' };
    }
    if (status === 429) {
      return { ok: false, code: 'rate_limited', retryAfter: retryAfter };
    }
    if (status === 0) {
      return { ok: false, code: 'network' };
    }
    return { ok: false, code: 'server_error' };
  }

  function formatEta(seconds) {
    if (!isFinite(seconds) || seconds <= 0) {
      return '';
    }
    if (seconds < 60) {
      return 'less than a minute left';
    }
    return 'about ' + plural(Math.round(seconds / 60), 'minute', 'minutes') + ' left';
  }

  /**
   * SHA-256 of a file as lowercase hex, or null when the browser cannot do it
   * (no Web Crypto, which needs https, or a file it cannot read). The check is
   * then simply skipped; the server still refuses a duplicate.
   *
   * shortcut: Web Crypto cannot hash a stream, so the whole file is read at
   * once. Files are at most the upload size limit (15 MB by default) and are
   * hashed one at a time, so memory stays small. Move to a streaming hash
   * (WASM) only if the limit grows a lot.
   */
  function sha256Hex(file, cryptoObj) {
    var c = cryptoObj || (typeof crypto !== 'undefined' ? crypto : null);
    if (!c || !c.subtle || typeof c.subtle.digest !== 'function' || !file || typeof file.arrayBuffer !== 'function') {
      return Promise.resolve(null);
    }
    return file.arrayBuffer()
      .then(function (buf) { return c.subtle.digest('SHA-256', buf); })
      .then(function (digest) {
        var bytes = new Uint8Array(digest);
        var out = '';
        for (var i = 0; i < bytes.length; i += 1) {
          out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
        }
        return out;
      })
      .catch(function () { return null; });
  }

  /** How long to wait before trying a refused photo again, in milliseconds. */
  function retryDelayMs(res, attempts) {
    var told = res.retryAfter > 0 ? res.retryAfter * 1000 : 0;
    var backoff = Math.min(30000, 2000 * Math.pow(2, Math.min(attempts, 5) - 1));
    if (res.code === 'busy') {
      return Math.max(told, backoff);
    }
    return told ? told + 250 : backoff;
  }

  /**
   * The upload queue. `send(item, onProgress)` starts one upload and returns
   * { promise, abort }; promise resolves to interpretResponse()'s shape and
   * onProgress(loaded, total) reports bytes, with loaded === total meaning the
   * bytes are all there and the server is now processing.
   *
   * Nothing picked is ever dropped. A photo waits ("queued") until the server
   * will take it: when the rolling limit or the simultaneous-upload limit says
   * wait, it goes back in line and the queue starts it later (honouring
   * Retry-After, with a backoff when none is given).
   *
   * Optional steps before a photo may queue, for the "already on the site"
   * check: hash(file) -> Promise<hex|null>, check(hexes) -> Promise<hexes the
   * person already has>. refresh() -> Promise<{remaining, resetTime}|null>
   * re-reads the allowance when the queue thinks it has run out.
   */
  function createQueue(options) {
    var send = options.send;
    var concurrency = options.concurrency || CONCURRENCY;
    var maxBytes = options.maxBytes;
    var hash = options.hash || null;
    var check = options.check || null;
    var checkMax = options.checkMax || 500;
    var refresh = options.refresh || null;
    var onChange = options.onChange || function () {};
    var onFinish = options.onFinish || function () {};
    var onPrepared = options.onPrepared || function () {};
    var now = options.now || function () { return Date.now(); };
    var later = options.later || function (fn, ms) { return setTimeout(fn, ms); };
    var unlater = options.unlater || function (id) { clearTimeout(id); };
    var items = [];
    var nextId = 1;
    var running = false;
    var startedAt = 0;
    var bytesAtStart = 0;
    var pausedUntil = 0; // nothing starts before this time (server said wait)
    var allow = null; // { remaining, resetAt } as far as this page knows
    var wake = null;
    var refreshing = false;
    var prep = { total: 0, done: 0 };

    function find(id) {
      for (var i = 0; i < items.length; i += 1) {
        if (items[i].id === id) {
          return items[i];
        }
      }
      return null;
    }

    function keyOf(file) {
      return [file.name, file.size, file.lastModified].join('|');
    }

    function set(item, patch) {
      for (var k in patch) {
        if (Object.prototype.hasOwnProperty.call(patch, k)) {
          item[k] = patch[k];
        }
      }
      onChange(item);
    }

    function active() {
      return items.filter(function (it) { return it.state === 'uploading' || it.state === 'processing'; });
    }

    function has(state) {
      return items.some(function (it) { return it.state === state; });
    }

    function setAllowance(a) {
      if (!a || typeof a.remaining !== 'number') {
        allow = null;
        return;
      }
      allow = { remaining: a.remaining, resetAt: a.resetTime ? new Date(a.resetTime).getTime() : 0 };
    }

    function add(files, fields) {
      var added = [];
      var seen = {};
      items.forEach(function (it) {
        if (it.state !== 'cancelled' && it.state !== 'skipped') {
          seen[keyOf(it.file)] = true;
        }
      });
      Array.prototype.forEach.call(files, function (file) {
        var key = keyOf(file);
        var problem = seen[key] ? 'duplicate' : checkFile(file, maxBytes);
        seen[key] = true;
        var item = {
          id: nextId,
          file: file,
          name: file.name || 'photo',
          size: file.size || 0,
          loaded: 0,
          state: problem === 'duplicate' ? 'skipped' : problem ? 'failed' : hash ? 'checking' : 'queued',
          code: problem,
          serverMessage: '',
          result: null,
          hash: null,
          attempts: 0,
          fields: running ? fields || null : null,
          abort: null,
          // Instant (client-side) failures cannot succeed on retry.
          retryable: !problem,
        };
        nextId += 1;
        items.push(item);
        added.push(item);
        onChange(item);
      });
      var toCheck = added.filter(function (it) { return it.state === 'checking'; });
      if (toCheck.length) {
        prepare(toCheck);
      }
      if (running) {
        pump();
      }
      return added;
    }

    // Hash each new photo, ask which the person already has, and only then let
    // the rest wait in line. Any failure here just means "no information":
    // the server refuses a duplicate itself.
    function prepare(batch) {
      if (prep.done >= prep.total) {
        prep = { total: 0, done: 0 };
      }
      prep.total += batch.length;
      var earlier = {};
      items.forEach(function (it) {
        if (it.hash && batch.indexOf(it) === -1 && it.state !== 'cancelled') {
          earlier[it.hash] = true;
        }
      });
      var chain = Promise.resolve();
      batch.forEach(function (item) {
        chain = chain.then(function () {
          if (item.state !== 'checking') {
            prep.done += 1;
            return null;
          }
          return hash(item.file).then(
            function (h) { item.hash = h || null; },
            function () { item.hash = null; }
          ).then(function () {
            prep.done += 1;
            onChange(item);
          });
        });
      });
      chain.then(function () {
        var live = batch.filter(function (it) { return it.state === 'checking'; });
        var hashes = [];
        live.forEach(function (it) {
          if (it.hash && hashes.indexOf(it.hash) === -1) {
            hashes.push(it.hash);
          }
        });
        var known = [];
        var asked = Promise.resolve(true);
        if (check && hashes.length) {
          for (var i = 0; i < hashes.length; i += checkMax) {
            asked = asked.then(function (ok) {
              var part = hashes.slice(this.from, this.from + checkMax);
              return check(part).then(function (found) {
                known = known.concat(found || []);
                return ok;
              }, function () { return false; });
            }.bind({ from: i }));
          }
        }
        return asked.then(function (checked) {
          var knownSet = {};
          known.forEach(function (h) { knownSet[h] = true; });
          var firstOf = {};
          var out = { total: live.length, already: 0, same: 0, fresh: 0, checked: checked && hashes.length > 0 };
          live.forEach(function (it) {
            if (it.state !== 'checking') {
              return;
            }
            if (it.hash && knownSet[it.hash]) {
              out.already += 1;
              set(it, { state: 'already', code: 'already_uploaded', retryable: false });
            } else if (it.hash && (firstOf[it.hash] || earlier[it.hash])) {
              out.same += 1;
              set(it, { state: 'skipped', code: 'duplicate', retryable: false });
            } else {
              if (it.hash) {
                firstOf[it.hash] = true;
              }
              out.fresh += 1;
              set(it, { state: 'queued' });
            }
          });
          onPrepared(out);
          if (running) {
            pump();
          }
        });
      });
    }

    function finish() {
      running = false;
      onFinish(counts());
    }

    function schedule(ms) {
      if (wake !== null) {
        unlater(wake);
      }
      wake = later(function () {
        wake = null;
        pump();
      }, Math.max(0, ms) + 20);
    }

    /** Seconds until the next waiting photo may start, or 0 when none is held back. */
    function waitSeconds() {
      var ms = pausedUntil - now();
      return running && ms > 0 && has('queued') ? Math.ceil(ms / 1000) : 0;
    }

    function pump() {
      if (!running) {
        return;
      }
      var t = now();
      var queued = items.filter(function (it) { return it.state === 'queued'; });
      if (active().length === 0 && queued.length === 0 && !has('checking')) {
        finish();
        return;
      }
      if (!queued.length) {
        return;
      }
      if (pausedUntil > t) {
        schedule(pausedUntil - t);
        return;
      }
      if (allow && allow.remaining <= 0) {
        if (allow.resetAt > t) {
          pausedUntil = allow.resetAt;
          schedule(allow.resetAt - t);
          onChange(queued[0]);
          return;
        }
        // The window should have moved on: ask the server how much room there is.
        if (refresh && !refreshing) {
          refreshing = true;
          refresh().then(function (a) { return a; }, function () { return null; }).then(function (a) {
            refreshing = false;
            setAllowance(a);
            if (allow && allow.remaining <= 0 && allow.resetAt <= now()) {
              allow = null; // the server disagrees with its own clock: just try
            }
            pump();
          });
          return;
        }
        if (refreshing) {
          return;
        }
        allow = null;
      }
      var slots = concurrency - active().length;
      for (var i = 0; i < queued.length && slots > 0 && (!allow || allow.remaining > 0); i += 1, slots -= 1) {
        if (allow) {
          allow.remaining -= 1;
        }
        startOne(queued[i]);
      }
    }

    function startOne(item) {
      set(item, { state: 'uploading', loaded: 0, code: null, serverMessage: '' });
      var handle = send(item, function (loaded, total) {
        if (item.state !== 'uploading') {
          return;
        }
        set(item, { loaded: Math.min(loaded, item.size), state: total && loaded >= total ? 'processing' : 'uploading' });
      });
      item.abort = handle.abort;
      handle.promise.then(function (res) {
        item.abort = null;
        if (item.state === 'cancelled') {
          return;
        }
        if (res.ok && res.duplicate) {
          // The server had it already and gave the slot back.
          if (allow) {
            allow.remaining += 1;
          }
          set(item, { state: 'already', loaded: 0, code: 'already_uploaded', retryable: false, result: res });
        } else if (res.ok) {
          set(item, { state: 'done', loaded: item.size, result: res });
        } else if (res.code === 'rate_limited' || res.code === 'busy') {
          // Not a failure: back in line, started again when the server says so.
          item.attempts += 1;
          var wait = retryDelayMs(res, item.attempts);
          pausedUntil = Math.max(pausedUntil, now() + wait);
          if (res.code === 'rate_limited') {
            allow = { remaining: 0, resetAt: now() + wait };
          }
          set(item, { state: 'queued', loaded: 0, code: res.code, serverMessage: '' });
        } else {
          set(item, { state: 'failed', loaded: 0, code: res.code, serverMessage: res.serverMessage || '' });
          if (STOP_CODES.indexOf(res.code) !== -1) {
            // Sending more would fail the same way: hold the rest with the
            // same reason, still retryable, instead of hammering the server.
            items.forEach(function (it) {
              if (it.state === 'queued') {
                set(it, { state: 'failed', code: res.code, serverMessage: '' });
              }
            });
          }
        }
        pump();
      });
    }

    function start(fields) {
      items.forEach(function (it) {
        if (it.state === 'queued' && !it.fields) {
          it.fields = fields || null;
        }
      });
      if (!has('queued')) {
        return false;
      }
      if (!running) {
        running = true;
        startedAt = now();
        bytesAtStart = progress().loaded;
      }
      pump();
      return true;
    }

    function retry(id, fields) {
      var item = find(id);
      if (!item || !item.retryable || (item.state !== 'failed' && item.state !== 'cancelled')) {
        return false;
      }
      set(item, { state: 'queued', code: null, serverMessage: '', loaded: 0, attempts: 0, fields: item.fields || fields || null });
      return start(fields);
    }

    function retryFailed(fields) {
      var any = false;
      items.forEach(function (it) {
        if (it.retryable && it.state === 'failed') {
          set(it, { state: 'queued', code: null, serverMessage: '', loaded: 0, attempts: 0 });
          any = true;
        }
      });
      return any ? start(fields) : false;
    }

    function cancel(id) {
      var item = find(id);
      // Once the bytes are in, the server is already saving the photo, so a
      // cancel then would only hide a photo that still gets added.
      if (!item || (item.state !== 'queued' && item.state !== 'uploading' && item.state !== 'checking')) {
        return false;
      }
      var abort = item.state === 'uploading' ? item.abort : null;
      set(item, { state: 'cancelled', code: 'cancelled', loaded: 0 });
      if (abort) {
        abort();
      }
      if (running) {
        pump();
      }
      return true;
    }

    function cancelAll() {
      items.slice().forEach(function (it) {
        if (it.state === 'queued' || it.state === 'uploading' || it.state === 'checking') {
          cancel(it.id);
        }
      });
    }

    function remove(id) {
      var item = find(id);
      var open = ['uploading', 'processing', 'queued', 'checking'];
      if (!item || open.indexOf(item.state) !== -1) {
        return false;
      }
      items.splice(items.indexOf(item), 1);
      return true;
    }

    function clearFinished() {
      var open = ['queued', 'uploading', 'processing', 'checking'];
      var removed = items.filter(function (it) { return open.indexOf(it.state) === -1; });
      items = items.filter(function (it) { return removed.indexOf(it) === -1; });
      return removed;
    }

    function counts() {
      var c = { total: items.length, checking: 0, queued: 0, uploading: 0, processing: 0, done: 0, already: 0, failed: 0,
        cancelled: 0, skipped: 0, awaitingGuardian: 0, rejected: 0 };
      items.forEach(function (it) {
        c[it.state] += 1;
        if (it.state === 'failed' && !it.retryable) {
          c.rejected += 1;
        }
        if (it.state === 'done' && it.result && it.result.sharing === 'awaiting_guardian') {
          c.awaitingGuardian += 1;
        }
      });
      return c;
    }

    /** Overall progress over the photos actually being sent. */
    function progress() {
      var loaded = 0;
      var total = 0;
      items.forEach(function (it) {
        if (it.state === 'done' || it.state === 'processing') {
          total += it.size;
          loaded += it.size;
        } else if (it.state === 'uploading' || it.state === 'queued') {
          total += it.size;
          loaded += it.loaded;
        }
      });
      var percent = total ? Math.floor((loaded / total) * 100) : 0;
      var eta = NaN;
      var elapsed = (now() - startedAt) / 1000;
      if (running && elapsed >= 3 && loaded > bytesAtStart && !waitSeconds()) {
        eta = (total - loaded) / ((loaded - bytesAtStart) / elapsed);
      }
      return { loaded: loaded, total: total, percent: percent, eta: eta };
    }

    function isBusy() {
      return items.some(function (it) {
        return it.state === 'uploading' || it.state === 'processing' || it.state === 'checking' ||
          (running && it.state === 'queued');
      });
    }

    /** True while leaving the page would lose something: busy, or picked but not started. */
    function hasPending() {
      return isBusy() || has('queued');
    }

    return {
      add: add,
      start: start,
      retry: retry,
      retryFailed: retryFailed,
      cancel: cancel,
      cancelAll: cancelAll,
      remove: remove,
      clearFinished: clearFinished,
      counts: counts,
      progress: progress,
      isBusy: isBusy,
      hasPending: hasPending,
      isRunning: function () { return running; },
      setAllowance: setAllowance,
      waitSeconds: waitSeconds,
      checkProgress: function () { return { total: prep.total, done: prep.done }; },
      items: function () { return items.slice(); },
    };
  }

  /** One-line overall status while uploads run. `waitSec`: seconds until a held-back photo starts. */
  function overallText(c, p, waitSec) {
    // Files refused before sending are not part of "n of N".
    var finished = c.done + c.failed - (c.rejected || 0);
    var sending = finished + c.uploading + c.processing + c.queued;
    var parts = ['Uploading: ' + finished + ' of ' + sending + ' finished', p.percent + '%'];
    if (waitSec > 0) {
      parts.push('the next photo starts in about ' + plural(waitSec, 'second', 'seconds'));
    } else {
      var eta = formatEta(p.eta);
      if (eta) {
        parts.push(eta);
      }
    }
    return parts.join(', ');
  }

  /** Plain words for the result of the "already on the site?" check. */
  function precheckText(r) {
    if (!r.checked) {
      return plural(r.fresh + r.same, 'photo', 'photos') + ' ready. We could not check which are already on the site, ' +
        'so any that are will be skipped as they upload.';
    }
    var parts = [];
    if (r.already) {
      parts.push(r.already + ' of these ' + (r.already === 1 ? 'is' : 'are') + ' already on the site and will be skipped');
    }
    if (r.same) {
      parts.push(plural(r.same, 'is the same photo twice', 'are the same photo twice') + ' and will be skipped');
    }
    parts.push(r.fresh + (r.fresh === 1 ? ' is new' : ' are new'));
    return parts.join(', ') + '.';
  }

  /** The end-of-batch summary: what happened and what to do next. */
  function summarize(c, role) {
    var member = role === 'member';
    var lines = [];
    if (c.done) {
      lines.push(member
        ? 'They show up for the family once a parent approves them.'
        : 'New photos are private to parents until you share them.');
    }
    if (c.awaitingGuardian) {
      lines.push(plural(c.awaitingGuardian, 'photo is', 'photos are') +
        ' waiting for the other guardian to approve the sharing you picked.');
    }
    if (c.failed) {
      lines.push(plural(c.failed, 'photo', 'photos') + ' did not upload. They are listed below, ' +
        'each with the reason.' + (c.failed > (c.rejected || 0) ? ' Select Retry to try again.' : ''));
    }
    if (c.cancelled) {
      lines.push(plural(c.cancelled, 'photo was', 'photos were') + ' cancelled.');
    }
    if (c.already) {
      lines.push(plural(c.already, 'photo was', 'photos were') + ' already on the site and skipped.');
    }
    if (c.skipped) {
      lines.push(plural(c.skipped, 'duplicate was', 'duplicates were') + ' skipped.');
    }
    var headline = member
      ? plural(c.done, 'photo', 'photos') + ' sent' + (c.failed ? ', ' + c.failed + ' failed' : '')
      : plural(c.done, 'photo', 'photos') + ' added' + (c.failed ? ', ' + c.failed + ' failed' : '');
    return {
      headline: headline,
      lines: lines,
      tone: c.failed ? (c.done ? 'mixed' : 'error') : 'success',
      link: c.done
        ? member
          ? { href: '/home?uploaded=1#my-uploads', text: 'See the photos you sent in' }
          : { href: '/photos', text: 'View the new photos' }
        : null,
    };
  }

  /**
   * The report after a batch: the photos grouped by what happened to them.
   * Empty groups are left out.
   */
  function buildReport(list) {
    var groups = [
      { key: 'done', title: 'Uploaded', states: ['done'] },
      { key: 'already', title: 'Already on the site (skipped)', states: ['already', 'skipped'] },
      { key: 'waiting', title: 'Waiting or not sent', states: ['queued', 'checking', 'cancelled'] },
      { key: 'failed', title: 'Failed', states: ['failed'] },
    ];
    return groups
      .map(function (g) {
        return {
          key: g.key,
          title: g.title,
          items: list.filter(function (it) { return g.states.indexOf(it.state) !== -1; }),
        };
      })
      .filter(function (g) { return g.items.length > 0; });
  }

  var STATE_LABEL = {
    checking: 'Checking',
    queued: 'Waiting',
    uploading: 'Uploading',
    processing: 'Saving',
    done: 'Added',
    already: 'Already on the site',
    failed: 'Failed',
    cancelled: 'Cancelled',
    skipped: 'Skipped',
  };

  /** `waitSec`: seconds until the queue starts a waiting photo (0 or unknown: not shown). */
  function stateText(item, role, waitSec) {
    if (item.state === 'uploading') {
      if (!item.loaded) {
        return 'Starting';
      }
      return 'Uploading ' + (item.size ? Math.floor((item.loaded / item.size) * 100) : 0) + '%';
    }
    if (item.state === 'queued' && waitSec > 0) {
      return 'Waiting, starts in about ' + plural(waitSec, 'second', 'seconds');
    }
    if (item.state === 'processing') {
      return 'Saving (removing location details)';
    }
    if (item.state === 'done') {
      if (role === 'member') {
        return 'Sent for approval';
      }
      return item.result && item.result.sharing === 'awaiting_guardian' ? 'Added, sharing awaits a guardian' : 'Added';
    }
    return STATE_LABEL[item.state] || item.state;
  }

  // --- Browser wiring ---

  function xhrSend(url, csrf) {
    return function (item, onProgress) {
      var xhr = new XMLHttpRequest();
      var promise = new Promise(function (resolve) {
        var data = new FormData();
        data.append('_csrf', csrf);
        if (item.fields && item.fields.caption) {
          data.append('caption', item.fields.caption);
        }
        if (item.fields && item.fields.profileId) {
          data.append('profileId', item.fields.profileId);
        }
        data.append('image', item.file, item.name);
        xhr.open('POST', url);
        xhr.setRequestHeader('Accept', 'application/json');
        xhr.timeout = 10 * 60 * 1000;
        xhr.upload.onprogress = function (e) {
          if (e.lengthComputable) {
            onProgress(e.loaded, e.total);
          }
        };
        xhr.upload.onload = function () {
          onProgress(item.size, item.size);
        };
        xhr.onload = function () {
          var json = null;
          if (/json/.test(xhr.getResponseHeader('Content-Type') || '')) {
            try {
              json = JSON.parse(xhr.responseText);
            } catch {
              json = null;
            }
          }
          // A redirect to the sign-in page is followed silently by XHR.
          var toLogin = /\/login(\?|$)/.test(String(xhr.responseURL || '').replace(/#.*$/, ''));
          resolve(interpretResponse(xhr.status, json, toLogin, xhr.getResponseHeader('Retry-After')));
        };
        xhr.onerror = function () { resolve({ ok: false, code: 'network' }); };
        xhr.ontimeout = function () { resolve({ ok: false, code: 'network' }); };
        xhr.onabort = function () { resolve({ ok: false, code: 'cancelled' }); };
        xhr.send(data);
      });
      return { promise: promise, abort: function () { xhr.abort(); } };
    };
  }

  /** Asks the server which of these hashes the signed-in person already has. */
  function fetchKnown(url, csrf) {
    return function (hashes) {
      return fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ hashes: hashes }),
      })
        .then(function (res) { return res.ok ? res.json() : Promise.reject(new Error('check failed')); })
        .then(function (json) { return Array.isArray(json.known) ? json.known : []; });
    };
  }

  function readAllowance(form) {
    var remaining = form.getAttribute('data-remaining');
    if (remaining === null || remaining === '' || !isFinite(Number(remaining))) {
      return null;
    }
    return {
      remaining: Number(remaining),
      limit: Number(form.getAttribute('data-rate')) || 60,
      resetTime: form.getAttribute('data-reset-time') || null,
    };
  }

  // Names (never contents) of photos still waiting, so a reload can say what to pick again.
  var WAITING_KEY = 'cubhouse-upload-waiting';

  function mount(doc) {
    var form = doc.querySelector('[data-upload-form]');
    if (!form || typeof FormData === 'undefined' || typeof XMLHttpRequest === 'undefined') {
      return;
    }
    var q = function (sel) { return form.querySelector(sel); };
    var input = q('[data-upload-input]');
    var submitBtn = q('[data-upload-submit]');
    var drop = q('[data-upload-drop]');
    var queueBox = q('[data-upload-queue]');
    var list = q('[data-upload-list]');
    var overall = q('[data-upload-overall]');
    var bar = q('[data-upload-progress]');
    var keepOpen = q('[data-upload-keep-open]');
    var summaryBox = q('[data-upload-summary]');
    var precheckBox = q('[data-upload-precheck]');
    var resumedBox = q('[data-upload-resumed]');
    var live = q('[data-upload-live]');
    var status = q('[data-upload-status]');
    var retryAllBtn = q('[data-upload-retry-all]');
    var cancelAllBtn = q('[data-upload-cancel-all]');
    var clearBtn = q('[data-upload-clear]');
    var captionInput = q('[data-upload-caption]');
    var csrfInput = form.querySelector('input[name="_csrf"]');
    if (!input || !submitBtn || !list) {
      return;
    }
    var csrf = csrfInput ? csrfInput.value : '';
    var role = form.getAttribute('data-uploader-role') || 'member';
    var maxBytes = Number(form.getAttribute('data-max-bytes')) || 15 * 1024 * 1024;
    var allowanceBox = q('[data-upload-allowance]');
    var allowanceUrl = form.getAttribute('data-allowance-url');
    var checkUrl = form.getAttribute('data-check-url');
    var allowance = readAllowance(form);
    var labelOne = submitBtn.getAttribute('data-label-one') || 'Upload';
    var rows = {};
    var countdown = null;
    var MAX_PREVIEWS = 24; // shortcut: decoding hundreds of phone photos at once can exhaust a phone's memory.

    // Enhance: many files, no native "required" (the queue decides), the
    // single-photo preview is replaced by the list.
    input.multiple = true;
    input.removeAttribute('required');
    form.classList.add('upload-enhanced');
    var pickLabel = q('[data-upload-pick-label]');
    if (pickLabel) {
      pickLabel.textContent = 'Choose photos';
    }
    var dropText = q('[data-upload-drop-text]');
    if (dropText) {
      dropText.hidden = false;
    }
    var multiHint = q('[data-upload-multi-hint]');
    if (multiHint) {
      multiHint.hidden = false;
    }

    function renderAllowance() {
      if (allowance && allowanceBox) {
        allowanceBox.textContent = allowanceText(allowance);
      }
    }

    // Re-reads what is left from the server (the same gate that enforces it).
    // The queue uses it to know when waiting photos may start.
    function refreshAllowance() {
      if (!allowanceUrl || typeof fetch === 'undefined') {
        return Promise.resolve(null);
      }
      return fetch(allowanceUrl, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
        .then(function (res) { return res.ok ? res.json() : null; })
        .then(function (json) {
          if (json && typeof json.remaining === 'number') {
            allowance = { remaining: json.remaining, limit: json.limit, resetTime: json.resetTime || null };
            renderAllowance();
            return json;
          }
          return null;
        })
        .catch(function () { return null; }); // keep the last known numbers; the server still enforces the limit
    }

    function fields() {
      var profile = form.elements.profileId;
      return {
        caption: captionInput ? captionInput.value.trim() : '',
        profileId: profile ? profile.value : '',
      };
    }

    function announce(text) {
      if (live) {
        // Clear first so the same words are announced again.
        live.textContent = '';
        setTimeout(function () { live.textContent = text; }, 50);
      }
    }

    function store(fn) {
      try {
        return fn(window.sessionStorage);
      } catch {
        return null; // private mode or storage blocked: the reminder is optional
      }
    }

    function saveWaiting() {
      var names = queue.items()
        .filter(function (it) { return ['queued', 'checking', 'uploading', 'processing'].indexOf(it.state) !== -1; })
        .map(function (it) { return it.name; });
      store(function (s) {
        if (names.length) {
          s.setItem(WAITING_KEY, JSON.stringify(names.slice(0, 200)));
        } else {
          s.removeItem(WAITING_KEY);
        }
      });
    }

    var queue = createQueue({
      send: xhrSend(form.getAttribute('action'), csrf),
      maxBytes: maxBytes,
      concurrency: Number(form.getAttribute('data-concurrency')) || CONCURRENCY,
      hash: function (file) { return sha256Hex(file); },
      check: checkUrl && typeof fetch !== 'undefined' ? fetchKnown(checkUrl, csrf) : null,
      checkMax: Number(form.getAttribute('data-check-max')) || 500,
      refresh: refreshAllowance,
      onChange: function (item) {
        renderRow(item);
        scheduleOverall();
        // Instant (client-side) failures are announced together by addFiles().
        if (item.state === 'failed' && item.retryable) {
          announce(item.name + ' failed. ' + reason(item));
        }
      },
      onPrepared: function (r) {
        var text = precheckText(r);
        if (precheckBox) {
          precheckBox.textContent = text;
          precheckBox.hidden = false;
        }
        announce(text + (r.fresh ? ' Select ' + submitBtn.textContent + ' to start.' : ''));
        renderOverall();
      },
      onFinish: function (c) {
        refreshAllowance();
        renderOverall();
        renderSummary(c);
      },
    });
    queue.setAllowance(allowance);

    function reason(item) {
      return messageFor(item.code, { maxBytes: maxBytes, serverMessage: item.serverMessage });
    }

    function el(tag, cls, text) {
      var node = doc.createElement(tag);
      if (cls) {
        node.className = cls;
      }
      if (text !== undefined) {
        node.textContent = text;
      }
      return node;
    }

    function button(text, label, onClick) {
      var b = el('button', 'btn-sm', text);
      b.type = 'button';
      b.setAttribute('aria-label', label);
      b.addEventListener('click', onClick);
      return b;
    }

    // A small preview from the file the browser still holds. The object URL is
    // released as soon as the picture has loaded, so nothing lingers.
    function makeThumb(file, allow) {
      var blank = function () {
        var b = el('span', 'upload-item-thumb upload-item-thumb-blank');
        b.setAttribute('aria-hidden', 'true');
        return b;
      };
      if (!allow || !/^image\/(jpeg|png|webp|avif)$/.test(file.type)) {
        return blank();
      }
      var thumb = el('img', 'upload-item-thumb');
      thumb.alt = '';
      var url = URL.createObjectURL(file);
      thumb.onload = function () { URL.revokeObjectURL(url); };
      thumb.onerror = function () {
        // Not a real image: show the plain placeholder, not a broken icon.
        URL.revokeObjectURL(url);
        if (thumb.parentNode) {
          thumb.parentNode.replaceChild(blank(), thumb);
        }
      };
      thumb.src = url;
      return thumb;
    }

    var previews = 0;

    function renderRow(item) {
      var row = rows[item.id];
      if (!row) {
        var li = el('li', 'upload-item');
        li.tabIndex = -1;
        previews += 1;
        var thumb = makeThumb(item.file, previews <= MAX_PREVIEWS && item.state !== 'failed');
        var main = el('div', 'upload-item-main');
        var name = el('span', 'upload-item-name', item.name);
        var size = el('span', 'upload-item-size muted', formatBytes(item.size));
        var state = el('span', 'upload-item-state');
        var icon = el('span', 'upload-item-icon');
        icon.setAttribute('aria-hidden', 'true');
        var stateLabel = el('span');
        state.appendChild(icon);
        state.appendChild(stateLabel);
        var bar1 = el('progress', 'upload-item-bar');
        bar1.max = 100;
        bar1.setAttribute('aria-label', 'Upload progress for ' + item.name);
        var why = el('p', 'upload-item-reason');
        var actions = el('div', 'upload-item-actions');
        main.appendChild(name);
        main.appendChild(size);
        main.appendChild(state);
        main.appendChild(bar1);
        main.appendChild(why);
        li.appendChild(thumb);
        li.appendChild(main);
        li.appendChild(actions);
        list.appendChild(li);
        row = { li: li, stateLabel: stateLabel, bar: bar1, why: why, actions: actions, lastState: null };
        rows[item.id] = row;
      }
      row.li.className = 'upload-item is-' + item.state;
      row.stateLabel.textContent = stateText(item, role, queue.waitSeconds());
      row.bar.hidden = item.state !== 'uploading' && item.state !== 'processing';
      if (item.state === 'processing' || (item.state === 'uploading' && !item.loaded)) {
        row.bar.removeAttribute('value'); // indeterminate while the server works
      } else {
        row.bar.value = item.size ? Math.floor((item.loaded / item.size) * 100) : 0;
      }
      var showWhy = item.state === 'failed' || item.state === 'skipped' || item.state === 'already';
      row.why.hidden = !showWhy;
      row.why.textContent = showWhy ? reason(item) : '';
      if (row.lastState !== item.state) {
        row.lastState = item.state;
        renderActions(item, row);
      }
    }

    function retryOne(item) {
      showList();
      queue.retry(item.id, fields());
      refreshControls();
    }

    function renderActions(item, row) {
      var hadFocus = row.li.contains(doc.activeElement);
      row.actions.textContent = '';
      if (item.state === 'queued' || item.state === 'uploading' || item.state === 'checking') {
        row.actions.appendChild(button('Cancel', 'Cancel ' + item.name, function () { queue.cancel(item.id); }));
      }
      if ((item.state === 'failed' || item.state === 'cancelled') && item.retryable) {
        row.actions.appendChild(button('Retry', 'Retry ' + item.name, function () { retryOne(item); }));
      }
      if (['failed', 'cancelled', 'skipped', 'already'].indexOf(item.state) !== -1) {
        row.actions.appendChild(button('Remove', 'Remove ' + item.name + ' from the list', function () {
          if (queue.remove(item.id)) {
            row.li.remove();
            delete rows[item.id];
            renderOverall();
          }
        }));
      }
      if (item.state === 'done' && item.result && item.result.photo && item.result.photo.url) {
        var a = el('a', 'btn-sm', 'View');
        a.href = item.result.photo.url;
        a.setAttribute('aria-label', 'View ' + item.name);
        row.actions.appendChild(a);
      }
      // A clicked button may have just disappeared: keep focus in the row.
      if (hadFocus && !row.li.contains(doc.activeElement)) {
        var next = row.actions.querySelector('button, a');
        (next || row.li).focus();
      }
    }

    var overallPending = false;
    function scheduleOverall() {
      if (overallPending) {
        return;
      }
      overallPending = true;
      (window.requestAnimationFrame || setTimeout)(function () {
        overallPending = false;
        renderOverall();
      });
    }

    // While photos wait for the server, count down and keep each row's
    // "starts in ~N s" fresh.
    function tickCountdown() {
      var waiting = queue.waitSeconds() > 0;
      if (waiting && !countdown) {
        countdown = setInterval(function () {
          queue.items().forEach(function (it) {
            if (it.state === 'queued') {
              renderRow(it);
            }
          });
          renderOverall();
        }, 1000);
      } else if (!waiting && countdown) {
        clearInterval(countdown);
        countdown = null;
      }
    }

    function renderOverall() {
      var c = queue.counts();
      var p = queue.progress();
      var busy = queue.isBusy();
      queueBox.hidden = c.total === 0;
      if (c.checking) {
        var k = queue.checkProgress();
        overall.textContent = 'Checking which photos are already on the site: ' + Math.min(k.done, k.total) + ' of ' + k.total + '.';
        bar.max = Math.max(1, k.total);
        bar.value = k.done;
        bar.hidden = false;
      } else if (busy) {
        bar.max = 100;
        overall.textContent = overallText(c, p, queue.waitSeconds());
        bar.value = p.percent;
        bar.hidden = false;
      } else if (c.queued) {
        bar.max = 100;
        overall.textContent = plural(c.queued, 'photo', 'photos') + ' ready to upload.';
        bar.hidden = true;
      } else {
        bar.max = 100;
        bar.hidden = !c.done;
        bar.value = 100;
        overall.textContent = c.total ? 'Finished.' : '';
      }
      // Stays visible for as long as anything is still going or waiting.
      keepOpen.hidden = !queue.hasPending();
      if (busy) {
        summaryBox.hidden = true;
        list.hidden = false;
      }
      refreshControls();
      renderAllowance();
      tickCountdown();
      saveWaiting();
    }

    function refreshControls() {
      var c = queue.counts();
      var busy = queue.isBusy();
      var retryable = queue.items().filter(function (it) { return it.state === 'failed' && it.retryable; }).length;
      retryAllBtn.hidden = busy || retryable === 0;
      retryAllBtn.textContent = 'Retry all failed (' + retryable + ')';
      cancelAllBtn.hidden = !busy;
      clearBtn.hidden = busy || c.total === 0;
      submitBtn.disabled = busy || c.queued === 0;
      if (c.checking) {
        submitBtn.textContent = 'Checking...';
      } else if (busy) {
        submitBtn.textContent = 'Uploading...';
      } else if (c.queued > 1) {
        submitBtn.textContent = (role === 'member' ? 'Send ' : 'Upload ') + c.queued + ' photos' +
          (role === 'member' ? ' to parents' : '');
      } else {
        submitBtn.textContent = labelOne;
      }
    }

    function showList() {
      summaryBox.hidden = true;
      list.hidden = false;
    }

    // The report after a batch: grouped, with names and thumbnails from the
    // files this page still holds, and a Retry for each failed photo.
    function renderReport(into) {
      var shown = 0;
      var report = el('div', 'upload-report');
      buildReport(queue.items()).forEach(function (g) {
        var section = el('section', 'upload-report-group upload-report-' + g.key);
        var heading = el('h3', 'upload-report-title', g.title + ' (' + g.items.length + ')');
        section.appendChild(heading);
        var ul = el('ul', 'upload-report-list');
        ul.setAttribute('aria-label', g.title);
        g.items.forEach(function (it) {
          shown += 1;
          var li = el('li', 'upload-report-item');
          li.appendChild(makeThumb(it.file, shown <= MAX_PREVIEWS));
          var text = el('span', 'upload-report-text');
          text.appendChild(el('span', 'upload-item-name', it.name));
          if (g.key === 'failed' || g.key === 'already' || g.key === 'waiting') {
            text.appendChild(el('span', 'upload-item-reason', g.key === 'waiting' && it.state === 'queued'
              ? 'Still waiting. It starts on its own.' : reason(it)));
          }
          li.appendChild(text);
          if (g.key === 'failed' && it.retryable) {
            li.appendChild(button('Retry', 'Retry ' + it.name, function () { retryOne(it); }));
          }
          ul.appendChild(li);
        });
        section.appendChild(ul);
        report.appendChild(section);
      });
      into.appendChild(report);
    }

    function renderSummary(c) {
      if (!c.done && !c.failed && !c.cancelled && !c.already && !c.skipped) {
        summaryBox.hidden = true;
        return;
      }
      var s = summarize(c, role);
      summaryBox.textContent = '';
      summaryBox.className = 'upload-summary upload-summary-' + s.tone;
      summaryBox.appendChild(el('p', 'upload-summary-headline', s.headline + '.'));
      s.lines.forEach(function (line) { summaryBox.appendChild(el('p', '', line)); });
      if (s.link) {
        var a = el('a', 'primary-button', s.link.text);
        a.href = s.link.href;
        summaryBox.appendChild(a);
      }
      renderReport(summaryBox);
      summaryBox.hidden = false;
      list.hidden = true; // the report below the summary replaces the live list
      announce(s.headline + '. ' + s.lines.join(' '));
      summaryBox.focus();
    }

    function addFiles(files) {
      if (!files || !files.length) {
        return;
      }
      showList();
      if (precheckBox) {
        precheckBox.hidden = true;
      }
      var added = queue.add(files, fields());
      var bad = added.filter(function (it) { return it.state === 'failed'; }).length;
      renderOverall();
      var msg = plural(added.length - bad, 'photo', 'photos') + ' picked. Checking which are already on the site.';
      if (bad) {
        msg += ' ' + plural(bad, 'file', 'files') + ' cannot be uploaded; the list says why.';
      }
      if (status) {
        status.textContent = msg;
      }
      announce(msg);
    }

    input.addEventListener('change', function () {
      addFiles(input.files);
      // Reset so picking the same photos again still fires "change".
      input.value = '';
    });

    if (drop) {
      ['dragenter', 'dragover'].forEach(function (type) {
        drop.addEventListener(type, function (e) {
          e.preventDefault();
          drop.classList.add('is-dragover');
        });
      });
      ['dragleave', 'drop'].forEach(function (type) {
        drop.addEventListener(type, function (e) {
          e.preventDefault();
          drop.classList.remove('is-dragover');
        });
      });
      drop.addEventListener('drop', function (e) {
        addFiles(e.dataTransfer && e.dataTransfer.files);
      });
      // A photo dropped just outside the box must not navigate away and lose the list.
      ['dragover', 'drop'].forEach(function (type) {
        doc.addEventListener(type, function (e) {
          if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') !== -1) {
            e.preventDefault();
          }
        });
      });
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (submitBtn.disabled) {
        input.focus();
        return;
      }
      // Read the allowance first so the queue knows how many may start now.
      var go = function (a) {
        queue.setAllowance(a || allowance);
        if (!queue.start(fields())) {
          input.focus();
          return;
        }
        if (status) {
          status.textContent = '';
        }
        var c = queue.counts();
        announce('Uploading ' + plural(c.queued + c.uploading, 'photo', 'photos') + '.');
        renderOverall();
      };
      refreshAllowance().then(go);
    });

    retryAllBtn.addEventListener('click', function () {
      showList();
      queue.retryFailed(fields());
      renderOverall();
    });
    cancelAllBtn.addEventListener('click', function () {
      queue.cancelAll();
      renderOverall();
    });
    clearBtn.addEventListener('click', function () {
      queue.clearFinished().forEach(function (it) {
        if (rows[it.id]) {
          rows[it.id].li.remove();
          delete rows[it.id];
        }
      });
      showList();
      if (precheckBox) {
        precheckBox.hidden = true;
      }
      if (status) {
        status.textContent = '';
      }
      renderOverall();
      input.focus();
    });

    // After a reload or a closed tab: say which photos never went up.
    var stranded = store(function (s) {
      var raw = s.getItem(WAITING_KEY);
      s.removeItem(WAITING_KEY);
      return raw ? JSON.parse(raw) : null;
    });
    if (stranded && stranded.length && resumedBox) {
      resumedBox.textContent = '';
      resumedBox.appendChild(el('p', '', strandedText(stranded)));
      resumedBox.hidden = false;
    }

    renderAllowance();

    // Leaving would lose the photos still waiting (they live only in this page).
    window.addEventListener('beforeunload', function (e) {
      if (queue.hasPending()) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  /** Reminder after the page closed with photos still waiting. */
  function strandedText(names) {
    var shown = names.slice(0, 8).join(', ');
    return plural(names.length, 'photo was', 'photos were') + ' still waiting when this page was last closed (' + shown +
      (names.length > 8 ? ', and ' + (names.length - 8) + ' more' : '') + '). They were not uploaded. Please pick them ' +
      'again: photos that already went up are skipped automatically.';
  }

  return {
    checkFile: checkFile,
    messageFor: messageFor,
    interpretResponse: interpretResponse,
    createQueue: createQueue,
    summarize: summarize,
    buildReport: buildReport,
    precheckText: precheckText,
    strandedText: strandedText,
    sha256Hex: sha256Hex,
    retryDelayMs: retryDelayMs,
    resetPhrase: resetPhrase,
    allowanceText: allowanceText,
    limitsText: limitsText,
    overallText: overallText,
    formatBytes: formatBytes,
    formatEta: formatEta,
    stateText: stateText,
    mount: mount,
    CONCURRENCY: CONCURRENCY,
  };
});
