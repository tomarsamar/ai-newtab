/**
 * Writing to (and reading) the user's Google Doc: the watchlist, and any other
 * named section of it.
 *
 * The Google Docs API has no anonymous write, even for a doc shared as
 * "anyone with the link can edit": every write needs an OAuth token, and
 * chrome.identity would need a Google Cloud OAuth client registered against
 * this extension's ID. A small Apps Script web app bound to the doc avoids all
 * of that. It runs as the doc's owner, so the extension only POSTs JSON to its
 * URL. The user deploys it once from the doc (Extensions → Apps Script) and
 * pastes the URL into Settings (`docScriptUrl`).
 */

export interface WatchlistItem {
  title: string;
  /** e.g. "Prime Video", "Netflix". */
  service?: string;
  /** Absolute http(s) URL; the title is linked to it in the doc. */
  url?: string;
  /** One line on why it's worth watching. */
  note?: string;
}

export interface DocScriptResult {
  ok: boolean;
  /** addWatchlist: the title was already in the doc, so nothing was added. */
  duplicate?: boolean;
  /** readDoc: the doc's plain text. */
  text?: string;
  /** readDoc: one entry per non-empty line of the doc, or of the section asked for. */
  items?: string[];
  /** removeFromDocSection: whether a matching bullet was found and deleted. */
  removed?: boolean;
  error?: string;
}

/** The section addToWatchlist writes under. */
export const WATCHLIST_SECTION = "Watchlist";

const MAX_FIELD = 500;

/** The deployment URL Apps Script gives a web app: https://script.google.com/macros/s/<id>/exec */
export function looksLikeDocScriptUrl(value: string): boolean {
  return /^https:\/\/script\.google\.com\/(a\/[^/]+\/)?macros\/s\/[\w-]+\/exec\/?$/.test(value.trim());
}

function clean(value: unknown, max = MAX_FIELD): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/g, " ").trim().slice(0, max);
  return trimmed || undefined;
}

/** Keep only well-formed fields from what model-written page code sent. */
export function sanitizeItem(raw: unknown): WatchlistItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const title = clean(r.title);
  if (!title) return null;
  let url = clean(r.url, 2000);
  if (url) {
    try {
      const parsed = new URL(url);
      url = parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : undefined;
    } catch {
      url = undefined;
    }
  }
  return { title, service: clean(r.service), url, note: clean(r.note) };
}

async function call(scriptUrl: string, init: RequestInit): Promise<DocScriptResult> {
  // The extension's host permissions exempt this from CORS. Apps Script answers
  // with a redirect to script.googleusercontent.com, which fetch follows.
  const res = await fetch(scriptUrl, { ...init, redirect: "follow", credentials: "omit" });
  const text = await res.text();
  if (!res.ok) throw new Error(`The doc script answered ${res.status}.`);
  try {
    return JSON.parse(text) as DocScriptResult;
  } catch {
    // An HTML page here is almost always a Google sign-in or permission page:
    // the web app wasn't deployed with "Who has access: Anyone".
    throw new Error("The doc script didn't return JSON. Redeploy it with 'Who has access: Anyone'.");
  }
}

function post(scriptUrl: string, payload: Record<string, unknown>): Promise<DocScriptResult> {
  return call(scriptUrl, {
    method: "POST",
    // text/plain avoids a CORS preflight Apps Script can't answer; doPost parses it.
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(payload),
  });
}

/** Add a title to the "Watchlist" section, unless it's already in the doc. */
export function addToWatchlist(scriptUrl: string, item: WatchlistItem): Promise<DocScriptResult> {
  return post(scriptUrl, { action: "addWatchlist", ...item });
}

/** Append one bullet to the end of a named section, creating its heading if missing. */
export function appendToDocSection(scriptUrl: string, section: string, text: string): Promise<DocScriptResult> {
  return post(scriptUrl, { action: "append", section, text });
}

/** Delete the first bullet in a section whose text matches exactly. */
export function removeFromDocSection(scriptUrl: string, section: string, text: string): Promise<DocScriptResult> {
  return post(scriptUrl, { action: "remove", section, text });
}

/** The whole doc's text and lines, or with `section`, only that section's bullets (in `items`). */
export function readDoc(scriptUrl: string, section?: string): Promise<DocScriptResult> {
  const url = section ? `${scriptUrl}?section=${encodeURIComponent(section)}` : scriptUrl;
  return call(url, { method: "GET" });
}

/** The ID in a Google Doc link (docs.google.com/document/d/<id>/...), or null. */
export function docIdFromLink(link: string): string | null {
  const match = link.trim().match(/\/document\/(?:u\/\d+\/)?d\/([\w-]{20,})/);
  return match ? match[1] : null;
}

/** The script for the user to paste, with their doc's ID filled in. */
export function docAppsScript(docId: string): string {
  return DOC_APPS_SCRIPT.replace("__DOC_ID__", docId);
}

/** What the user pastes into the doc's Apps Script editor (see docAppsScript). */
export const DOC_APPS_SCRIPT = `// AI Homepage doc writer. Paste into Extensions > Apps Script of your Google Doc,
// then Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone).

function doPost(e) {
  var data = JSON.parse(e.postData.contents);
  var body = getDoc().getBody();

  if (data.action === 'addWatchlist') {
    var title = String(data.title || '').trim();
    if (!title) return reply({ ok: false, error: 'No title' });
    if (hasTitle(body, title)) return reply({ ok: true, duplicate: true });

    var line = title;
    if (data.service) line += ' (' + data.service + ')';
    if (data.note) line += ' - ' + data.note;
    line += '  [added ' + today() + ']';
    var item = appendToSection(body, 'Watchlist', line);
    if (data.url) item.editAsText().setLinkUrl(0, title.length - 1, data.url);
    return reply({ ok: true });
  }

  if (data.action === 'append') {
    var section = String(data.section || '').trim();
    var text = String(data.text || '').trim();
    if (!section || !text) return reply({ ok: false, error: 'section and text are required' });
    appendToSection(body, section, text);
    return reply({ ok: true });
  }

  if (data.action === 'remove') {
    var removed = removeFromSection(body, String(data.section || '').trim(), String(data.text || '').trim());
    return reply({ ok: true, removed: removed });
  }

  return reply({ ok: false, error: 'Unknown action' });
}

// ?section=Name returns only that section's bullets; no parameter returns the whole doc.
function doGet(e) {
  var body = getDoc().getBody();
  var section = e && e.parameter && e.parameter.section ? String(e.parameter.section).trim() : '';
  if (section) {
    var range = sectionRange(body, section);
    var bullets = [];
    if (range) {
      for (var i = range.start + 1; i < range.end; i++) {
        var t = textOf(body.getChild(i)).trim();
        if (t) bullets.push(t);
      }
    }
    return reply({ ok: true, items: bullets });
  }
  var text = body.getText();
  var items = text.split('\\n')
    .map(function (l) { return l.trim(); })
    .filter(function (l) { return l; });
  return reply({ ok: true, text: text, items: items });
}

// { start: heading index, end: index of the next heading or the doc's end }, or null.
function sectionRange(body, section) {
  var n = body.getNumChildren();
  for (var i = 0; i < n; i++) {
    var el = body.getChild(i);
    if (isHeading(el) && textOf(el).trim().toLowerCase() === section.toLowerCase()) {
      var end = n;
      for (var j = i + 1; j < n; j++) {
        if (isHeading(body.getChild(j))) { end = j; break; }
      }
      return { start: i, end: end };
    }
  }
  return null;
}

// Deletes the first bullet in the section whose text matches exactly. Returns whether it found one.
function removeFromSection(body, section, text) {
  var range = section && text ? sectionRange(body, section) : null;
  if (!range) return false;
  for (var i = range.start + 1; i < range.end; i++) {
    var el = body.getChild(i);
    if (textOf(el).trim() === text) {
      // A doc can't lose its last paragraph; blank it instead.
      if (i === body.getNumChildren() - 1) el.editAsText().setText('');
      else body.removeChild(el);
      return true;
    }
  }
  return false;
}

// Inserts a bullet at the end of the section under the heading named section,
// adding that heading at the end of the doc if there isn't one.
function appendToSection(body, section, text) {
  var range = sectionRange(body, section);
  var item;
  if (!range) {
    body.appendParagraph(section).setHeading(DocumentApp.ParagraphHeading.HEADING2);
    item = body.appendListItem(text);
  } else if (range.end >= body.getNumChildren()) {
    item = body.appendListItem(text);
  } else {
    item = body.insertListItem(range.end, text);
  }
  return item.setGlyphType(DocumentApp.GlyphType.BULLET);
}

// The doc's ID: the part of its link between /d/ and /edit.
var DOC_ID = '__DOC_ID__';

// A bound script's web app may not have an "active" document, so fall back to the ID.
function getDoc() {
  try {
    var active = DocumentApp.getActiveDocument();
    if (active) return active;
  } catch (err) {}
  return DocumentApp.openById(DOC_ID);
}

// Plain text of a body child; Element.asText() is a cast and throws on paragraphs.
function textOf(el) {
  var type = el.getType();
  if (type === DocumentApp.ElementType.PARAGRAPH) return el.asParagraph().getText();
  if (type === DocumentApp.ElementType.LIST_ITEM) return el.asListItem().getText();
  return '';
}

function isHeading(el) {
  return el.getType() === DocumentApp.ElementType.PARAGRAPH &&
    el.asParagraph().getHeading() !== DocumentApp.ParagraphHeading.NORMAL;
}

function hasTitle(body, title) {
  var want = title.toLowerCase();
  var paras = body.getParagraphs(); // includes list items
  for (var i = 0; i < paras.length; i++) {
    var text = paras[i].getText().trim().toLowerCase();
    if (text === want || text.indexOf(want + ' ') === 0) return true;
  }
  return false;
}

function today() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'd MMM yyyy');
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
`;
