'use strict';

/**
 * The one HTML email layout. Every message the site sends goes through it:
 * invites, guardian and member notices, support-action notices, the test
 * email and the operator alerts. scripts/send-alert.js requires this file
 * directly, so it must never import app config, the store or the logger.
 *
 *   renderEmail({ subject, text }) -> { html, text }
 *
 * A caller supplies only a subject and the body text. The layout adds the
 * branded header, colours (light and dark), footer, the hidden inbox preview
 * line (the first line of the text) and the plain-text part.
 *
 * Optional extras, all absent by default:
 *   appName     brand name (default 'Cubhouse')
 *   codeBox     { label, code }: a boxed, select-all code under the text
 *   button      { label, url }: a call-to-action button (http/https only)
 *   after       more text, same rules, placed below the code box and button
 *   footerNote  replaces the default footer line "Sent by <appName>."
 *
 * Body text rules (the same for `text` and `after`):
 *   - a blank line starts a new paragraph
 *   - a single newline is a line break
 *   - lines starting with "- " become a bullet list
 *   - a bare http(s) URL becomes a link
 *   Everything else is plain text; all of it is HTML-escaped.
 *
 * Built to render in Gmail, Apple Mail and Outlook: table layout, inline
 * styles, email-safe font fallbacks, 560px card, and a <style> block used
 * only for dark-mode and narrow-screen overrides (clients that drop it still
 * get the light layout). Nothing is loaded from anywhere: no images, fonts,
 * pixels or stylesheets, so opening the email tells nobody anything.
 */

// The site's light and dark palettes (public/styles.css).
const LIGHT = {
  bg: '#f3ecdc',
  surface: '#fffaf0',
  text: '#33291f',
  muted: '#7a6a56',
  accent: '#2f6b4f',
  accentText: '#fffaf0',
  pineDeep: '#234e3a',
  honey: '#e0a53f',
  honeySoft: '#f8e9cc',
  sky: '#dcefef',
  border: '#e3d7bf',
};
const DARK = {
  bg: '#15201a',
  surface: '#1e2a22',
  text: '#ece5d6',
  muted: '#a6b0a0',
  accent: '#6fbf95',
  accentText: '#11211a',
  honey: '#e8bb63',
  honeySoft: '#33301f',
  sky: '#27404a',
  border: '#33443a',
};

const HEADING_FONT = "'Fredoka', 'Nunito', 'Trebuchet MS', 'Segoe UI', Arial, sans-serif";
const BODY_FONT = "'Nunito', 'Segoe UI', -apple-system, Helvetica, Arial, sans-serif";
const CODE_FONT = "'SFMono-Regular', Menlo, Consolas, 'Courier New', monospace";

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** One line of display text: no control characters, collapsed spaces. */
function oneLine(value, max = 80) {
  return Array.from(String(value === null || value === undefined ? '' : value))
    .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Link targets are http(s) only: a mail client must never get javascript: or data:. */
function safeUrl(url) {
  const value = String(url || '');
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(value)) {
    throw new Error('email link must be an http(s) URL');
  }
  return value;
}

const e = escapeHtml;

const URL_RE = /https?:\/\/[^\s<>"']+/g;
const TRAILING_PUNCT = /[.,;:!?)\]]+$/;

/** Escape one line and turn bare http(s) URLs into links. */
function inlineHtml(line) {
  let out = '';
  let last = 0;
  for (const m of line.matchAll(URL_RE)) {
    const url = m[0].replace(TRAILING_PUNCT, '');
    out += e(line.slice(last, m.index));
    out += `<a class="ch-link" href="${e(url)}" style="color:${LIGHT.accent};">${e(url)}</a>`;
    last = m.index + url.length;
  }
  return out + e(line.slice(last));
}

/** Split body text into paragraphs: { lines } or { bullets }. */
function parseBody(text) {
  const paragraphs = String(text === null || text === undefined ? '' : text)
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/)
    .map((p) => p.split('\n').map((l) => l.trim()).filter(Boolean))
    .filter((lines) => lines.length);
  const out = [];
  for (const lines of paragraphs) {
    // A paragraph may mix text lines and "- " bullets: split it into runs.
    let run = null;
    for (const line of lines) {
      const bullet = /^- (.*)$/.exec(line);
      const kind = bullet ? 'bullets' : 'lines';
      if (!run || run.kind !== kind) {
        // `cont`: same paragraph as the run before, so the text part keeps it on the next line.
        run = { kind, items: [], cont: Boolean(run) };
        out.push(run);
      }
      run.items.push(bullet ? bullet[1] : line);
    }
  }
  return out;
}

function bodyHtml(paras, { size, lastMargin }) {
  return paras
    .map((p, i) => {
      const margin = i === paras.length - 1 ? lastMargin : 12;
      const style = `margin:0 0 ${margin}px;font-family:${BODY_FONT};font-size:${size}px;line-height:1.6;color:${LIGHT.text};`;
      if (p.kind === 'bullets') {
        const items = p.items.map((b) => `<li style="margin:0 0 4px;">${inlineHtml(b)}</li>`).join('');
        return `<ul class="ch-text" style="${style}padding-left:22px;">${items}</ul>`;
      }
      return `<p class="ch-text" style="${style}">${p.items.map(inlineHtml).join('<br>')}</p>`;
    })
    .join('\n      ');
}

function bodyText(paras) {
  return paras
    .map((p, i) => {
      const lines = p.items.map((l) => (p.kind === 'bullets' ? `- ${l}` : l)).join('\n');
      return i === 0 ? lines : `${p.cont ? '\n' : '\n\n'}${lines}`;
    })
    .join('');
}

/** "[Cubhouse] Subject" becomes "Subject": the heading does not repeat the prefix. */
function headingOf(subject, app) {
  const line = oneLine(subject, 120);
  const prefix = `[${app}]`;
  return line.startsWith(prefix) ? line.slice(prefix.length).trim() : line;
}

function darkCss() {
  const D = DARK;
  return `
  @media (prefers-color-scheme: dark) {
    .ch-bg { background-color: ${D.bg} !important; }
    .ch-card { background-color: ${D.surface} !important; border-color: ${D.border} !important; }
    .ch-sky { background-color: ${D.sky} !important; }
    .ch-text { color: ${D.text} !important; }
    .ch-muted { color: ${D.muted} !important; }
    .ch-badge { background-color: ${D.honeySoft} !important; border-color: ${D.honey} !important; }
    .ch-codebox { background-color: ${D.honeySoft} !important; border-color: ${D.honey} !important; }
    .ch-code { color: ${D.text} !important; }
    .ch-btn { background-color: ${D.accent} !important; }
    .ch-btn a { color: ${D.accentText} !important; }
    .ch-link { color: ${D.accent} !important; }
  }`;
}

function codeBoxRow(codeBox) {
  const L = LIGHT;
  return `    <tr><td class="ch-pad" style="padding:0 32px;">
      <p class="ch-muted" style="margin:0 0 8px;font-family:${BODY_FONT};font-size:13px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:${L.muted};">${e(codeBox.label)}</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        <td class="ch-codebox" align="center" bgcolor="${L.honeySoft}" style="background-color:${L.honeySoft};border:2px dashed ${L.honey};border-radius:14px;padding:18px 12px;">
          <span class="ch-code" style="font-family:${CODE_FONT};font-size:26px;line-height:1.3;font-weight:700;letter-spacing:2px;color:${L.text};-webkit-user-select:all;user-select:all;white-space:nowrap;">${e(codeBox.code)}</span>
        </td>
      </tr></table>
    </td></tr>`;
}

function buttonRow(button, link, hasCode) {
  const L = LIGHT;
  return `    <tr><td align="center" class="ch-pad" style="padding:${hasCode ? 26 : 4}px 32px 6px;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td class="ch-btn" align="center" bgcolor="${L.accent}" style="background-color:${L.accent};border-radius:999px;border-bottom:3px solid ${L.pineDeep};">
          <a href="${e(link)}" target="_blank" rel="noopener" style="display:inline-block;padding:13px 30px;font-family:${HEADING_FONT};font-size:17px;font-weight:700;color:${L.accentText};text-decoration:none;border-radius:999px;">${e(button.label)}</a>
        </td>
      </tr></table>
    </td></tr>`;
}

function renderEmail({ subject, text, appName, codeBox, button, after, footerNote } = {}) {
  const app = oneLine(appName, 60) || 'Cubhouse';
  const heading = headingOf(subject, app);
  const body = parseBody(text);
  const tail = parseBody(after);
  const L = LIGHT;
  const link = button ? safeUrl(button.url) : null;
  const preheader = oneLine(body.length ? body[0].items[0] : heading, 140);
  const hasMore = Boolean(codeBox || button || tail.length);
  const footer = footerNote ? oneLine(footerNote, 200) : `Sent by ${app}.`;

  // Plain text, built from the same parsed pieces so it never drifts from the HTML.
  const t = [];
  if (body.length) {
    t.push(bodyText(body), '');
  }
  if (codeBox) {
    t.push(`${codeBox.label}:`, '', `    ${codeBox.code}`, '');
  }
  if (button) {
    t.push(`${button.label}: ${link}`, '');
  }
  if (tail.length) {
    t.push(bodyText(tail), '');
  }
  t.push(`- ${app}`, '', footer);

  const rows = [
    `    <tr><td class="ch-pad" style="padding:28px 32px ${hasMore ? 8 : 28}px;">
      <h1 class="ch-text" style="margin:0 0 14px;font-family:${HEADING_FONT};font-size:24px;line-height:1.3;font-weight:700;color:${L.text};">${e(heading)}</h1>
      ${bodyHtml(body, { size: 16, lastMargin: hasMore ? 20 : 0 })}
    </td></tr>`,
  ];
  if (codeBox) {
    rows.push(codeBoxRow(codeBox));
  }
  if (button) {
    rows.push(buttonRow(button, link, Boolean(codeBox)));
  }
  if (tail.length) {
    rows.push(`    <tr><td class="ch-pad" style="padding:20px 32px 28px;">
      ${bodyHtml(tail, { size: 15, lastMargin: 0 })}
    </td></tr>`);
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${e(heading || app)}</title>
<style>
  :root { color-scheme: light dark; supported-color-schemes: light dark; }
  @media (max-width: 600px) {
    .ch-card { width: 100% !important; }
    .ch-pad { padding-left: 22px !important; padding-right: 22px !important; }
    .ch-code { font-size: 19px !important; letter-spacing: 0.5px !important; }
  }${darkCss()}
</style>
</head>
<body class="ch-bg" style="margin:0;padding:0;background-color:${L.bg};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${e(preheader)}</div>
<table role="presentation" class="ch-bg" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${L.bg}" style="background-color:${L.bg};">
<tr><td align="center" style="padding:28px 12px;">
  <table role="presentation" class="ch-card" width="560" cellpadding="0" cellspacing="0" border="0" bgcolor="${L.surface}" style="width:560px;max-width:560px;background-color:${L.surface};border:2px dashed ${L.border};border-radius:18px;border-collapse:separate;overflow:hidden;">
    <tr><td class="ch-sky ch-pad" bgcolor="${L.sky}" style="background-color:${L.sky};padding:22px 32px 18px;border-radius:16px 16px 0 0;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td class="ch-badge" width="44" height="44" align="center" valign="middle" bgcolor="${L.honeySoft}" style="width:44px;height:44px;background-color:${L.honeySoft};border:2px solid ${L.honey};border-radius:50%;font-size:24px;line-height:44px;" aria-hidden="true">&#x1F43B;</td>
        <td class="ch-text" style="padding-left:12px;font-family:${HEADING_FONT};font-size:24px;font-weight:700;color:${L.text};letter-spacing:0.01em;">${e(app)}</td>
      </tr></table>
    </td></tr>
    <tr><td height="6" bgcolor="${L.pineDeep}" style="height:6px;line-height:6px;font-size:0;background-color:${L.pineDeep};">&nbsp;</td></tr>
${rows.join('\n')}
  </table>
  <p class="ch-muted" style="margin:16px 0 0;font-family:${BODY_FONT};font-size:12px;color:${L.muted};">${e(footer)}</p>
</td></tr>
</table>
</body>
</html>`;

  return { html, text: t.join('\n') };
}

module.exports = { renderEmail, escapeHtml, oneLine };
