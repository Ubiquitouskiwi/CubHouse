'use strict';

/*
 * Photo lightbox. Clicking a grid photo opens a full-size overlay. Clicking the
 * image toggles a zoomed-in state. Escape, the close button, or a click on the
 * backdrop closes it. Progressive enhancement: with JS off, each photo tile
 * still links to its detail page via the "Open" link.
 */
(function () {
  var lightbox = document.querySelector('[data-lightbox]');
  if (!lightbox) {
    return;
  }

  var image = lightbox.querySelector('[data-lightbox-image]');
  var frame = lightbox.querySelector('[data-lightbox-frame]') || image.parentNode;
  var caption = lightbox.querySelector('[data-lightbox-caption]');
  var pageLink = lightbox.querySelector('[data-lightbox-page]');
  var closeBtn = lightbox.querySelector('[data-lightbox-close]');

  // The address comes from a page attribute, so it is checked before use: it
  // must resolve to this site and, for the image, to a /media/ path. Anything
  // else (another origin, javascript:, data:) is ignored.
  function sameSitePath(value, prefix) {
    if (typeof value !== 'string' || value === '') {
      return '';
    }
    var url;
    try {
      url = new URL(value, window.location.origin);
    } catch (err) {
      return '';
    }
    if (url.origin !== window.location.origin || (prefix && url.pathname.indexOf(prefix) !== 0)) {
      return '';
    }
    return url.pathname + url.search;
  }

  function open(src, cap, href, protect) {
    var safeSrc = sameSitePath(src, '/media/');
    if (!safeSrc) {
      return;
    }
    image.setAttribute('src', safeSrc);
    image.setAttribute('alt', cap || 'Photo');
    caption.textContent = cap || '';
    var safeHref = sameSitePath(href, '/');
    if (pageLink && safeHref) {
      pageLink.setAttribute('href', safeHref);
    }
    frame.classList.remove('is-zoomed');
    // Protected photos: no context menu / drag on the frame (see photo-protect.js).
    image.draggable = !protect;
    frame.toggleAttribute('data-protect-photo', Boolean(protect));
    lightbox.hidden = false;
    document.body.classList.add('lightbox-open');
  }

  function close() {
    lightbox.hidden = true;
    image.setAttribute('src', '');
    frame.removeAttribute('data-protect-photo');
    frame.classList.remove('is-zoomed');
    document.body.classList.remove('lightbox-open');
  }

  // Wire up every photo trigger in the grid.
  document.querySelectorAll('[data-photo-open]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      open(
        btn.getAttribute('data-src'),
        btn.getAttribute('data-caption'),
        btn.getAttribute('data-href'),
        btn.hasAttribute('data-protect-photo')
      );
    });
  });

  // Click the image to toggle zoom. The listener is on the frame because a
  // protected image ignores the pointer (CSS), so the click lands on the frame.
  frame.addEventListener('click', function (e) {
    e.stopPropagation();
    frame.classList.toggle('is-zoomed');
  });

  if (closeBtn) {
    closeBtn.addEventListener('click', close);
  }

  // Click on the backdrop (not the figure) closes.
  lightbox.addEventListener('click', function (e) {
    if (e.target === lightbox) {
      close();
    }
  });

  // Escape closes.
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !lightbox.hidden) {
      close();
    }
  });
})();
