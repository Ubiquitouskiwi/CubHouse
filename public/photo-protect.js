'use strict';

/*
 * Deterrent for the browser's own "Save image" paths on photos the viewer may
 * not download. The server marks such photos with data-protect-photo (on the
 * tile, link, or frame around the image; the lightbox sets it while open).
 *
 * Only elements inside a marked container are affected: the context menu and
 * dragging are blocked there and nowhere else, so text fields, links, copy,
 * keyboard navigation and screen readers keep working. Alt text is untouched.
 *
 * This is a deterrent only. It does not stop screenshots, screen recording or
 * browser developer tools; the download ledger and the visible reference
 * mark on downloaded copies exist for that reason.
 */
(function (root) {
  var SELECTOR = '[data-protect-photo]';

  function isProtected(target) {
    return Boolean(target && target.closest && target.closest(SELECTOR));
  }

  function block(e) {
    if (isProtected(e.target)) {
      e.preventDefault();
    }
  }

  if (root.document) {
    root.document.addEventListener('contextmenu', block);
    root.document.addEventListener('dragstart', block);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { isProtected: isProtected };
  }
})(typeof window !== 'undefined' ? window : this);
