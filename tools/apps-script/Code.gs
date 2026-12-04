/* =====================================================================
   LSD sign-ups + calendar invitations — Google Apps Script
   (bound to the "LSD Attendance" sheet; runs as the sheet owner)
   ---------------------------------------------------------------------
   This file is a COPY kept in GitHub. It only runs inside Google:
     1. Sheet → Extensions → Apps Script → paste this file → Save.
     2. Services (+) → "Google Calendar API" → Add   (identifier: Calendar)
     3. Deploy → Manage deployments → ✏ → Version: New version → Deploy.
        Approve the permissions (Calendar, Sheets, fetch the site).
   The /exec URL stays the same, so the website needs no change.

   What it does
   • POST (Save my seat): name + email + session title.
       - Records ONLY the name in the sheet (Timestamp, Session, Date, Name).
       - Uses the email once, to add the person as a guest of that session's
         Google Calendar event (created automatically the first time), and
         Google sends them the invitation. The email is never written to the
         sheet, cache, properties or logs.
   • GET ?action=count&id=… : number of guests invited (all of them).
     Returns only the number — never names or emails.
   • Session details (date, time, room, text) come from the live config.js,
     not from the visitor, so nobody can create fake events. If you change a
     session in config.js, the calendar event is updated for every guest the
     next time the site is visited.

   One session = one calendar event: each session in config.js has a fixed
   "id" (e.g. "lsd-001"); the event is linked to that id, so retitling or
   moving the session keeps the same event, guests and count.
   Guests can see the guest list (GUESTS_SEE_EACH_OTHER).

   Protections: plain-text storage (no formula injection), length caps,
   hidden bot-trap field, allowed email domains, real-session check,
   one sheet row per name per session, MAX_PER_HOUR sign-ups per hour.
   ===================================================================== */

var SITE_URL = "https://percygonzalo27.github.io/lsd-info/";
var CONFIG_URL = SITE_URL + "config.js";
/* Email domains allowed to receive invitations. [] = any address (current
   choice). To restrict, e.g. ["u-tokyo.ac.jp"] (subdomains included). */
var ALLOWED_DOMAINS = [];
var GUESTS_SEE_EACH_OTHER = true;      // guests can see the guest list in Google Calendar
var MAX_PER_HOUR = 60;                 // sign-ups per hour, all sessions together
var MAX_GUESTS_PER_SESSION = 200;      // hard cap per event (limits abuse)
var MAX_NAME = 80, MAX_EMAIL = 120;
var CALENDAR_ID = "primary";
var SERIES = "Lunch Science Discussion";

/* ---------------------------------------------------------------- POST */
function doPost(e) {
  var p = (e && e.parameter) || {};
  if (p.website) return json_({ ok: true, status: "recorded" });        // bot trap

  var name  = clean_(p.name, MAX_NAME);
  var title = clean_(p.title, 200);
  var sid   = clean_(p.id, 60);
  var email = clean_(p.email, MAX_EMAIL).toLowerCase();
  if (!name || !title) return json_({ ok: false, status: "missing" });

  if (email) {
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email)) return json_({ ok: false, status: "bad_email" });
    if (!domainAllowed_(email)) return json_({ ok: false, status: "domain", allowed: ALLOWED_DOMAINS });
  }

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    if (!underHourlyLimit_()) return json_({ ok: false, status: "limit" });

    var ev = findSession_(sid, title);
    if (ev === null) return json_({ ok: false, status: "unknown_session" });
    if (ev && ev.end <= new Date()) return json_({ ok: false, status: "closed" });

    recordName_(name, ev ? ev.title : title, ev ? ev.dateLabel : clean_(p.date, 60));

    if (!email || !ev) return json_({ ok: true, status: "recorded" });  // old page / site unreachable

    var res = invite_(ev, email);
    email = "";                                                         // drop it as soon as possible
    return json_({ ok: true, status: res.status, count: res.count });
  } catch (err) {
    Logger.log("signup failed: " + (err && err.name ? err.name : "error"));  // never log the email
    return json_({ ok: false, status: "error" });
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}

/* ----------------------------------------------------------------- GET */
function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action === "count") {
    try {
      var sid = clean_(p.id, 60), title = clean_(p.title, 200);
      var cache = CacheService.getScriptCache(), key = "c_" + hash_((sid || title).toLowerCase());
      var hit = cache.get(key);
      if (hit !== null) return json_({ count: Number(hit) });
      var ev = findSession_(sid, title);
      var n = 0;
      if (ev) {
        var event = getOrSyncEvent_(ev, false);
        n = event ? attending_(event) : 0;
      }
      cache.put(key, String(n), 60);
      return json_({ count: n });
    } catch (err) {
      return json_({ count: null });
    }
  }
  return ContentService.createTextOutput("LSD attendance endpoint is running.");
}

/* ------------------------------------------------------------ calendar */
/* Add the email as a guest (Google sends the invitation). */
function invite_(ev, email) {
  var event = getOrSyncEvent_(ev, true);
  var attendees = event.attendees || [];
  for (var i = 0; i < attendees.length; i++)
    if (String(attendees[i].email).toLowerCase() === email) return { status: "already", count: attending_(event) };
  if (attending_(event) >= MAX_GUESTS_PER_SESSION) return { status: "full", count: attending_(event) };
  attendees.push({ email: email });
  var updated = Calendar.Events.patch({ attendees: attendees }, CALENDAR_ID, event.id, { sendUpdates: "all" });
  var n = attending_(updated);
  CacheService.getScriptCache().put("c_" + hash_(ev.key.toLowerCase()), String(n), 60);
  return { status: "invited", count: n };
}

/* One event per session (remembered by title). Created if missing; brought in
   line with config.js (time, room, text) if it was changed there. */
function getOrSyncEvent_(ev, create) {
  var props = PropertiesService.getScriptProperties();
  var key = "ev_" + hash_(ev.key.toLowerCase());
  var id = props.getProperty(key), event = null;
  if (id) {
    try { event = Calendar.Events.get(CALENDAR_ID, id); } catch (err) { event = null; }
    if (event && event.status === "cancelled") event = null;
  }
  var want = {
    summary: SERIES + ": " + ev.title,
    location: ev.location,
    description: ev.description + "\n\n" + SITE_URL,
    start: { dateTime: ev.start.toISOString(), timeZone: "Asia/Tokyo" },
    end: { dateTime: ev.end.toISOString(), timeZone: "Asia/Tokyo" },
    guestsCanSeeOtherGuests: GUESTS_SEE_EACH_OTHER,
    guestsCanInviteOthers: false
  };
  if (!event) {
    if (!create) return null;
    event = Calendar.Events.insert(want, CALENDAR_ID, { sendUpdates: "none" });
    props.setProperty(key, event.id);
    return event;
  }
  var changed = event.summary !== want.summary || (event.location || "") !== want.location ||
    (event.description || "") !== want.description ||
    new Date(event.start.dateTime).getTime() !== ev.start.getTime() ||
    new Date(event.end.dateTime).getTime() !== ev.end.getTime() ||
    (event.guestsCanSeeOtherGuests !== false) !== GUESTS_SEE_EACH_OTHER;
  if (changed) event = Calendar.Events.patch(want, CALENDAR_ID, event.id, { sendUpdates: "all" });
  return event;
}

/* Everyone invited (the owner is not counted). */
function attending_(event) {
  return (event.attendees || []).filter(function (a) { return !a.organizer && !a.resource; }).length;
}

/* ----------------------------------------------------- sessions (config.js) */
/* Returns the session with this title, undefined if the site can't be read
   (sign-up still recorded, no invitation), or null if no such session. */
function findSession_(sid, title) {
  var list = loadSessions_();
  if (!list) return undefined;
  var id = String(sid || "").toLowerCase(), t = String(title || "").toLowerCase();
  for (var i = 0; i < list.length; i++) {
    if (id ? list[i].key.toLowerCase() === id : list[i].title.toLowerCase() === t) {
      var s = list[i];
      return { key: s.key, title: s.title, location: s.location, description: s.description,
               start: new Date(s.start), end: new Date(s.end), dateLabel: s.dateLabel };
    }
  }
  return null;
}

function loadSessions_() {
  var cache = CacheService.getScriptCache(), hit = cache.get("sessions");
  if (hit !== null) return JSON.parse(hit);
  try {
    var res = UrlFetchApp.fetch(CONFIG_URL + "?t=" + Date.now(), { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return null;
    var list = parseConfig_(res.getContentText());
    cache.put("sessions", JSON.stringify(list), 300);
    return list;
  } catch (err) { return null; }
}

/* Reads config.js as text (never runs it). */
function parseConfig_(src) {
  var code = stripComments_(src);
  var room = (code.match(/defaultRoom\s*:\s*"((?:[^"\\]|\\.)*)"/) || [])[1] || "";
  var dur = Number((code.match(/defaultDuration\s*:\s*(\d+)/) || [])[1] || 45);
  var at = code.indexOf("EVENTS");
  var open = code.indexOf("[", at), close = matching_(code, open);
  var body = code.slice(open + 1, close), out = [];
  objects_(body).forEach(function (o) {
    var f = {}, re = /\b(id|title|start|location|topic|speaker)\s*:\s*"((?:[^"\\]|\\.)*)"/g, m;
    while ((m = re.exec(o))) f[m[1]] = unesc_(m[2]);
    if (!f.title || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(f.start || "")) return;
    var d = Number((o.match(/\bduration\s*:\s*(\d+)/) || [])[1] || dur);
    var pts = [], tk = o.match(/\btakeaways\s*:\s*\[([\s\S]*?)\]/);
    if (tk) { var r2 = /"((?:[^"\\]|\\.)*)"/g, m2; while ((m2 = r2.exec(tk[1]))) if (m2[1]) pts.push(unesc_(m2[1])); }
    var x = f.start.match(/(\d+)-(\d+)-(\d+) (\d+):(\d+)/);
    var start = new Date(Date.UTC(+x[1], +x[2] - 1, +x[3], +x[4] - 9, +x[5]));
    var text = f.topic || pts.map(function (t) { return "• " + t; }).join("\n");
    out.push({
      key: f.id || f.title, title: f.title, location: f.location || room,
      start: start.getTime(), end: start.getTime() + d * 60000,
      description: text + (f.speaker ? "\n\nPresenter: " + f.speaker : ""),
      dateLabel: Utilities.formatDate(start, "Asia/Tokyo", "EEE, d MMM yyyy HH:mm") + " JST"
    });
  });
  return out;
}

function stripComments_(s) {
  var out = "", i = 0, q = null;
  while (i < s.length) {
    var c = s[i], n = s[i + 1];
    if (q) { out += c; if (c === "\\") { out += n; i += 2; continue; } if (c === q) q = null; i++; continue; }
    if (c === '"' || c === "'" || c === "`") { q = c; out += c; i++; continue; }
    if (c === "/" && n === "*") { var j = s.indexOf("*/", i + 2); i = j < 0 ? s.length : j + 2; continue; }
    if (c === "/" && n === "/") { var k = s.indexOf("\n", i); i = k < 0 ? s.length : k; continue; }
    out += c; i++;
  }
  return out;
}
function matching_(s, open) {
  var depth = 0, q = null;
  for (var i = open; i < s.length; i++) {
    var c = s[i];
    if (q) { if (c === "\\") { i++; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === "[" || c === "{") depth++;
    if (c === "]" || c === "}") { depth--; if (depth === 0) return i; }
  }
  return s.length;
}
function objects_(body) {
  var out = [], i = 0;
  while ((i = body.indexOf("{", i)) !== -1) { var j = matching_(body, i); out.push(body.slice(i, j + 1)); i = j + 1; }
  return out;
}
function unesc_(s) { return s.replace(/\\(["'\\])/g, "$1"); }

/* --------------------------------------------------------------- sheet */
function recordName_(name, title, dateLabel) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(["Timestamp", "Session", "Date", "Name"]);
    sheet.getRange("A1:D1").setFontWeight("bold");
  }
  var last = sheet.getLastRow();
  if (last >= 2) {
    var rows = sheet.getRange(2, 2, last - 1, 3).getDisplayValues();       // Session, Date, Name
    for (var i = 0; i < rows.length; i++)
      if (strip_(rows[i][0]) === title.toLowerCase() && strip_(rows[i][2]) === name.toLowerCase()) return;
  }
  var cells = sheet.getRange(last + 1, 1, 1, 4);
  cells.setNumberFormats([["yyyy-mm-dd hh:mm:ss", "@", "@", "@"]]);          // @ = plain text
  cells.setValues([[new Date(), safe_(title), safe_(dateLabel), safe_(name)]]);
}

/* ------------------------------------------------------------- helpers */
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function clean_(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function safe_(v) { return /^[=+\-@]/.test(v) ? "'" + v : v; }
function strip_(v) { return String(v).replace(/^'/, "").toLowerCase(); }
function domainAllowed_(email) {
  if (!ALLOWED_DOMAINS.length) return true;
  var d = email.split("@")[1];
  return ALLOWED_DOMAINS.some(function (a) { return d === a || d.slice(-(a.length + 1)) === "." + a; });
}
function underHourlyLimit_() {
  var cache = CacheService.getScriptCache();
  var key = "n_" + Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyyMMddHH");
  var n = Number(cache.get(key) || 0);
  if (n >= MAX_PER_HOUR) return false;
  cache.put(key, String(n + 1), 3600);
  return true;
}
function hash_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s)
    .map(function (b) { return ((b + 256) % 256).toString(16); }).join("").slice(0, 24);
}
