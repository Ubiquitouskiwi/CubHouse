# Photo save-path audit

What can a signed-in family member keep from photos the site displays, without the traced
download route? Read-only audit, made-up data only. Method: code read of `src/routes/photos.js`,
`src/media/pipeline.js`, `src/phototrace.js`, `src/security/headers.js`, the EJS views and
`public/*.js`, plus a throwaway test that boots the real app (in-memory store and media) with a
member account and two generated photos (downloads off, downloads on).

## What the browser can fetch

The image route is `GET /media/:photoId/:variant` (not `/photos/...`). Variants and sizes
(`VARIANTS` in `src/media/pipeline.js`; JPEG, mozjpeg, EXIF stripped):

| Variant   | Longest side | JPEG quality | Who may fetch it                      |
|-----------|--------------|--------------|---------------------------------------|
| `thumb`   | 480 px       | 74           | anyone who can view the photo         |
| `display` | 1600 px      | 82           | anyone who can view the photo         |
| `full`    | 4096 px      | 90           | parents only (members get 404)        |

Observed for a member, for a downloads-off and a downloads-on photo (identical): `thumb` 200,
`display` 200, `full` 404, unknown variant 404. Headers on every image: `Cache-Control: private,
no-store, max-age=0`, `Content-Disposition: inline`, `X-Content-Type-Options: nosniff`,
`Cross-Origin-Resource-Policy: same-origin`. Signed out: 302 to `/login`, no bytes. Outside the
photo's audience: 404 (same as a missing photo).

Where images are used: grid, album and home feed use `<img src=".../thumb">` (no `srcset`, no CSS
background images for photos). The lightbox (`public/lightbox.js`) sets one `<img>` to `.../display`
when a tile is clicked. The photo page shows `<img src=".../display">`. Carousel (`photo-carousel.js`)
only scrolls the home feed's thumbs. The full variant is never referenced in markup a member sees.

## Findings

| # | Gap | Severity | How verified |
|---|-----|----------|--------------|
| 1 | The `display` variant (up to 1600 px) is a clean copy, with no watermark or Ref code. A member can save it with right-click, long-press, drag, or "open image in new tab", for downloads-off and downloads-on photos alike. The watermark exists only on the `/photos/:id/download` output. | High (for downloads-off photos, this is a clean, untraced, near-print-size copy; for downloads-on photos it bypasses the ledger) | Code: `renderDownload` is called only in the download route. Test: `display` returned 200 to a member, no composite step in the media route. |
| 2 | Nothing discourages the browser's own save paths: no `contextmenu`, `dragstart`, `draggable`, `-webkit-touch-callout` or `user-select` handling anywhere. | Medium (casual bypass, the stated concern) | grep of `public/` and `src/views/`. |
| 3 | `thumb` (480 px) is also clean and saveable. | Low (small) | Same. |
| 4 | Server does not check `Sec-Fetch-Site`/`Dest`, so a request carrying the member's cookie from a cross-site context would be served. | Low: browsers do not send the cookie (`SameSite=Strict`) and CORP is `same-origin`, so a hotlink fails in a real browser. Matters only for a script holding the cookie, which could also use the site directly. | Test sent the cookie with `Sec-Fetch-Site: cross-site` by hand: 200. |
| 5 | Image URLs open directly in a new tab for a signed-in member. | Info: expected. Needed by the lightbox; every request is authorised and no-store. | Test. |
| 6 | Screenshots, screen recording, browser developer tools and a proxy cannot be stopped from a web page. No web API blocks OS screenshots; only native apps (for example Android `FLAG_SECURE`) can. | Inherent. Deterrents are the visible Ref code (once added to viewed copies, see below) and the download ledger. | Platform fact. |

Not gaps: signed-out access (302), outside-audience access (404), `full` for members (404), and the
download route (permission checked, ledger row written before bytes are sent, watermark burned in).

## Decisions

- Browser-level deterrents (finding 2) are cheap and are done in this change for every viewer who
  cannot download the photo. Rule: a photo image is protected unless the viewer holds the real
  download permission on that photo (`cap.download`). Parents and members with downloads on keep
  normal browser behaviour, plus the real Download button.
- Finding 1 is not fixed here. Watermarking `display` changes pipeline output and cost for every
  view, and the Ref code must say who viewed (a new ledger row per view or a per-session token).
  See `docs/PHOTO_SAVE_AUDIT.md#follow-up-design` below.

## Follow-up design

Smallest honest fix for finding 1: for non-parent viewers, composite the existing `watermarkSvg`
(token = a short per-viewer-per-photo Ref derived from an HMAC of user id and photo id, so no ledger
row per view) onto `display` and `thumb` at request time in `GET /media/...`, cache nothing
(`no-store` already). Cost: one sharp composite on a 1600 px JPEG per view (tens of ms). Open
choices for Tyler: show the Ref on thumbs too or only on display, and whether the HMAC Ref is
registered so a leaked copy can be traced back to the viewer (needs a lookup tool for guardians).
Not implemented because it changes what every member sees and the tracing semantics.
