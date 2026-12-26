/**
 * Writing to (and reading) the user's Google Doc or Sheet: the watchlist, and
 * any other named section of it (a heading in a Doc, a tab in a Sheet).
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

/**
 * Any https address that speaks the protocol below: an Apps Script web app
 * (https://script.google.com/macros/s/<id>/exec) or the user's own server,
 * whose secret key can be part of the path.
 */
export function looksLikeDocScriptUrl(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && url.hostname.includes(".") && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/** Whether the address is a Google Apps Script web app (its errors get Google-specific advice). */
export function isAppsScriptUrl(value: string): boolean {
  return hostOf(value.trim()) === "script.google.com";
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

/** Readable text of an HTML error page: its title, or the start of its body text. */
function pageSummary(html: string): string {
  const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim();
  const body = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const detail = body && body !== title ? body.slice(0, 300) : "";
  return [title, detail].filter(Boolean).join(": ");
}

const REDEPLOY_HINT =
  "In the Apps Script of your doc or sheet: Deploy → Manage deployments → pencil icon → set Who has access to 'Anyone' " +
  "(not 'Anyone with Google account'), Version 'New version', Deploy, and paste the /exec URL into Settings again.";

/** Google's Drive "Access denied / You need access" page: an unauthorized script, or an ID it can't open. */
const NEED_ACCESS_HINT =
  "Google won't run the web app at that URL. Usually the script was never authorized: in Apps Script pick doGet, " +
  "press Run once and allow access (Advanced → Go to the project if it warns), then Deploy → New deployment. " +
  "Otherwise the URL may not be the current deployment's: copy it again from Deploy → Manage deployments. " +
  "To check, open the URL in an Incognito window: it should show {\"ok\":true,...}.";

function isAccessFailure(res: Response): boolean {
  return res.status === 401 || res.status === 403 || hostOf(res.url) === "accounts.google.com";
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return ""; // res.url can be empty for opaque responses.
  }
}

/** Turn a failed response into an error that says what to do about it. */
function explain(res: Response, text: string, scriptUrl: string): string {
  if (!isAppsScriptUrl(scriptUrl)) return explainServer(res, text);
  const page = pageSummary(text);
  const seen = page ? ` Google said: "${page}".` : "";
  const host = hostOf(res.url);
  if (host === "accounts.google.com") {
    return `Google asked for a sign-in instead of running the script.${seen} ${REDEPLOY_HINT}`;
  }
  if (res.status === 401 || res.status === 403) {
    const hint = /you need access|access denied/i.test(page) ? NEED_ACCESS_HINT : REDEPLOY_HINT;
    return `Google refused to run the doc script (${res.status}${host ? ` from ${host}` : ""}).${seen} ${hint}`;
  }
  if (res.status === 404) {
    return `No web app at that URL (404). The deployment may have been archived; copy the current /exec URL from Deploy → Manage deployments.`;
  }
  if (res.ok) {
    // 200 with HTML: usually the script threw (Apps Script shows the error as a page).
    return `The doc script didn't return JSON.${seen} Check that the whole script was pasted and saved, then deploy a new version.`;
  }
  return `The doc script answered ${res.status}.${seen}`;
}

/** The same for the user's own server: no Google advice, and never the address (it holds the key). */
function explainServer(res: Response, text: string): string {
  const page = pageSummary(text);
  const seen = page ? ` It said: "${page.slice(0, 200)}".` : "";
  if (res.status === 404) return "The server answered 404: the address or the key in it is wrong. Paste the full address again.";
  if (res.status === 401 || res.status === 403) return `The server refused the request (${res.status}). Check the key in the address.${seen}`;
  if (res.ok) return `The server's reply wasn't JSON.${seen} Check that the address is the homepage one.`;
  return `The server answered ${res.status}.${seen}`;
}

async function call(scriptUrl: string, init: RequestInit): Promise<DocScriptResult> {
  // The extension's host permissions exempt this from CORS. Apps Script answers
  // with a 302 to script.googleusercontent.com, which fetch follows as a GET.
  // First without cookies, which is all an "Anyone" deployment needs and avoids
  // Google picking the wrong account when several are signed in.
  const res = await fetch(scriptUrl, { ...init, redirect: "follow", credentials: "omit" });
  const text = await res.text();
  if (res.ok && looksLikeJson(text)) return JSON.parse(text) as DocScriptResult;
  // Only Google's sign-in can help: never send the browser's cookies to another server.
  if (!isAppsScriptUrl(scriptUrl) || !isAccessFailure(res)) throw new Error(explain(res, text, scriptUrl));

  // Refused before doPost ran, so retrying can't write twice. With the user's
  // own Google sign-in, a deployment limited to their account still works.
  const retry = await fetch(scriptUrl, { ...init, redirect: "follow", credentials: "include" });
  const retryText = await retry.text();
  if (retry.ok && looksLikeJson(retryText)) return JSON.parse(retryText) as DocScriptResult;
  // Signed in, Google got further (e.g. the script itself failed): that's the error to show.
  if (!isAccessFailure(retry)) throw new Error(explain(retry, retryText, scriptUrl));
  throw new Error(`${explain(res, text, scriptUrl)} (It failed with your Google sign-in too.)`);
}

function looksLikeJson(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null;
  } catch {
    return false;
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

export type GoogleFileKind = "doc" | "sheet";

/**
 * The kind and ID of a Google Doc (docs.google.com/document/d/<id>/...) or
 * Sheet (docs.google.com/spreadsheets/d/<id>/...) link, or null.
 */
export function googleFileFromLink(link: string): { kind: GoogleFileKind; id: string } | null {
  const match = link.trim().match(/\/(document|spreadsheets)\/(?:u\/\d+\/)?d\/([\w-]{20,})/);
  if (!match) return null;
  return { kind: match[1] === "spreadsheets" ? "sheet" : "doc", id: match[2] };
}

/** The ID in a Google Doc link, or null (Sheets links return null; see googleFileFromLink). */
export function docIdFromLink(link: string): string | null {
  const file = googleFileFromLink(link);
  return file?.kind === "doc" ? file.id : null;
}

/** The script for the user to paste, with their doc's ID filled in. */
export function docAppsScript(docId: string): string {
  return DOC_APPS_SCRIPT.replace("__DOC_ID__", docId);
}

/** The script for a Google Sheet, with its ID filled in. Same web-app protocol as the doc script. */
export function sheetAppsScript(sheetId: string): string {
  return SHEET_APPS_SCRIPT.replace("__SHEET_ID__", sheetId);
}

/** The script to paste for a Doc or Sheet link, or null if the link is neither. */
export function appsScriptForLink(link: string): { kind: GoogleFileKind; script: string } | null {
  const file = googleFileFromLink(link);
  if (!file) return null;
  return { kind: file.kind, script: file.kind === "sheet" ? sheetAppsScript(file.id) : docAppsScript(file.id) };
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

/**
 * What the user pastes into a Google Sheet's Apps Script editor (see sheetAppsScript).
 * Each section is a tab: "Watchlist" (Title, Service, Note, Link, Added) and
 * "Memory" (Memory, Added). Tabs are created on first write.
 */
export const SHEET_APPS_SCRIPT = `// AI Homepage sheet writer. Paste into Extensions > Apps Script of your Google Sheet,
// then Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone).
// Each section is its own tab: "Watchlist" and "Memory". Tabs are created on first write.

var HEADERS = {
  watchlist: ['Title', 'Service', 'Note', 'Link', 'Added'],
  other: ['Text', 'Added']
};

function doPost(e) {
  var data = JSON.parse(e.postData.contents);

  if (data.action === 'addWatchlist') {
    var title = String(data.title || '').trim();
    if (!title) return reply({ ok: false, error: 'No title' });
    var sheet = getTab('Watchlist', true);
    var want = title.toLowerCase();
    // Matches the title cell exactly, or an unmigrated one-cell row "Title (Service) - note [added ...]".
    if (findRow(sheet, function (row) {
      var a = String(row[0]).trim().toLowerCase();
      if (a === want) return true;
      if (String(row[1] || '').trim() || a.indexOf(want) !== 0) return false;
      return /^ (\\(|- |\\[added )/.test(a.slice(want.length));
    }) > 0) {
      return reply({ ok: true, duplicate: true });
    }
    var url = String(data.url || '');
    var titleCell = url ? '=HYPERLINK("' + url.replace(/"/g, '%22') + '","' + title.replace(/"/g, '""') + '")' : literal(title);
    sheet.appendRow([titleCell, literal(data.service), literal(data.note), literal(url), today()]);
    return reply({ ok: true });
  }

  if (data.action === 'append') {
    var section = String(data.section || '').trim();
    var text = String(data.text || '').trim();
    if (!section || !text) return reply({ ok: false, error: 'section and text are required' });
    getTab(section, true).appendRow([literal(text), today()]);
    return reply({ ok: true });
  }

  if (data.action === 'remove') {
    var tab = getTab(String(data.section || '').trim(), false);
    var want = String(data.text || '').trim();
    var removed = false;
    if (tab && want) {
      var r = findRow(tab, function (row) { return lineOf(tab, row) === want || String(row[0]).trim() === want; });
      if (r > 0) { tab.deleteRow(r); removed = true; }
    }
    return reply({ ok: true, removed: removed });
  }

  return reply({ ok: false, error: 'Unknown action' });
}

// ?section=Name returns that tab's rows, one line each; no parameter returns every tab.
function doGet(e) {
  var section = e && e.parameter && e.parameter.section ? String(e.parameter.section).trim() : '';
  if (section) {
    var tab = getTab(section, false);
    return reply({ ok: true, items: tab ? linesOf(tab) : [] });
  }
  var items = [];
  var parts = [];
  getBook().getSheets().forEach(function (tab) {
    var lines = linesOf(tab);
    parts.push(tab.getName() + '\\n' + lines.join('\\n'));
    items.push(tab.getName());
    items = items.concat(lines);
  });
  return reply({ ok: true, text: parts.join('\\n\\n'), items: items });
}

// The tab named section (case-insensitive), created with a header row when create is true.
function getTab(section, create) {
  if (!section) return null;
  var book = getBook();
  var tabs = book.getSheets();
  for (var i = 0; i < tabs.length; i++) {
    if (tabs[i].getName().trim().toLowerCase() === section.toLowerCase()) {
      // An existing but empty tab (e.g. Sheet1 renamed) needs its header, since reads skip row 1.
      if (create && tabs[i].getLastRow() === 0) addHeader(tabs[i], section);
      return tabs[i];
    }
  }
  if (!create) return null;
  var tab = book.insertSheet(section);
  addHeader(tab, section);
  return tab;
}

function addHeader(tab, section) {
  var headers = section.toLowerCase() === 'watchlist' ? HEADERS.watchlist : HEADERS.other;
  tab.appendRow(headers);
  tab.setFrozenRows(1);
  tab.getRange(1, 1, 1, headers.length).setFontWeight('bold');
}

// Text that Sheets would read as a formula (=, +, -, @) is stored as literal text.
function literal(value) {
  var s = String(value == null ? '' : value);
  return /^[=+\\-@]/.test(s) ? "'" + s : s;
}

// Data rows (below the header), as arrays of displayed values.
function rowsOf(tab) {
  var last = tab.getLastRow();
  if (last < 2) return [];
  return tab.getRange(2, 1, last - 1, Math.max(tab.getLastColumn(), 1)).getDisplayValues();
}

// 1-based sheet row of the first data row that matches, or -1.
function findRow(tab, test) {
  var rows = rowsOf(tab);
  for (var i = 0; i < rows.length; i++) if (test(rows[i])) return i + 2;
  return -1;
}

// A row as one line: the watchlist reads like "Title (Service) - Note", other tabs show the first column.
function lineOf(tab, row) {
  if (tab.getName().trim().toLowerCase() !== 'watchlist') return String(row[0] || '').trim();
  var line = String(row[0] || '').trim();
  if (!line) return '';
  if (row[1]) line += ' (' + String(row[1]).trim() + ')';
  if (row[2]) line += ' - ' + String(row[2]).trim();
  return line;
}

function linesOf(tab) {
  return rowsOf(tab).map(function (row) { return lineOf(tab, row); }).filter(function (l) { return l; });
}

// One-time tidy-up, run by hand from the Apps Script editor (pick migrateWatchlist, press Run).
// Turns one-cell rows like "Title (Service) - note [added 7 Dec 2026]" (title linked) into
// Title / Service / Note / Link / Added columns. Rows that already use columns are kept. Safe to run twice.
function migrateWatchlist() {
  var tab = getTab('Watchlist', false);
  if (!tab || tab.getLastRow() === 0) return;
  var last = tab.getLastRow();
  var width = Math.max(tab.getLastColumn(), 5);
  var values = tab.getRange(1, 1, last, width).getDisplayValues();
  var formulas = tab.getRange(1, 1, last, width).getFormulas();
  var rich = tab.getRange(1, 1, last, 1).getRichTextValues();
  var out = [HEADERS.watchlist];
  for (var i = 1; i < last; i++) { // row 1 is a header either way
    var a = String(values[i][0]).trim();
    if (!a) continue;
    if (String(values[i][1]).trim() || formulas[i][0]) {
      out.push(values[i].slice(0, 5).map(function (v, k) { return formulas[i][k] || literal(v); }));
      continue;
    }
    var title = '', url = '';
    var runs = rich[i][0] ? rich[i][0].getRuns() : [];
    for (var r = 0; r < runs.length; r++) {
      if (runs[r].getLinkUrl()) { title = runs[r].getText().trim(); url = runs[r].getLinkUrl(); break; }
    }
    var rest = a;
    if (title && a.indexOf(title) === 0) rest = a.slice(title.length);
    else { var cut = a.indexOf(' ('); title = cut > 0 ? a.slice(0, cut) : a; rest = cut > 0 ? a.slice(cut) : ''; }
    var parsed = splitRest(rest);
    var service = parsed.service, note = parsed.note, added = parsed.added;
    var titleCell = url ? '=HYPERLINK("' + url.replace(/"/g, '%22') + '","' + title.replace(/"/g, '""') + '")' : literal(title);
    out.push([titleCell, literal(service), literal(note), literal(url), literal(added)]);
  }
  tab.clearContents();
  tab.getRange(1, 1, out.length, 5).setValues(out);
  tab.setFrozenRows(1);
  tab.getRange(1, 1, 1, 5).setFontWeight('bold');
}

// " (Service) - note [added 7 Dec 2026]" -> parts. Service may hold its own brackets.
function splitRest(rest) {
  var s = rest.trim(), service = '', added = '';
  var m = s.match(/\\s*\\[added ([^\\]]+)\\]\\s*$/);
  if (m) { added = m[1]; s = s.slice(0, m.index).trim(); }
  if (s.charAt(0) === '(') {
    var depth = 0;
    for (var i = 0; i < s.length; i++) {
      if (s.charAt(i) === '(') depth++;
      else if (s.charAt(i) === ')' && --depth === 0) { service = s.slice(1, i); s = s.slice(i + 1).trim(); break; }
    }
  }
  if (s.charAt(0) === '-') s = s.slice(1).trim();
  return { service: service, note: s, added: added };
}

// The sheet's ID: the part of its link between /d/ and /edit.
var SHEET_ID = '__SHEET_ID__';

// A bound script's web app may not have an "active" spreadsheet, so fall back to the ID.
function getBook() {
  try {
    var active = SpreadsheetApp.getActiveSpreadsheet();
    if (active) return active;
  } catch (err) {}
  return SpreadsheetApp.openById(SHEET_ID);
}

function today() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'd MMM yyyy');
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
`;
