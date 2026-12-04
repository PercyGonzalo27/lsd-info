/* =====================================================================
   LSD attendance — Google Apps Script (bound to the "LSD Attendance" sheet)
   ---------------------------------------------------------------------
   Copy of the script that receives "Save my seat" sign-ups. It does NOT run
   from GitHub: paste it into the sheet's Extensions → Apps Script, then
   Deploy → Manage deployments → ✏ (edit) → Version: New version → Deploy.
   Editing the existing deployment keeps the same /exec URL (SITE.formUrl).

   Receives POST fields: name, title, date  (+ "website", a hidden trap field).
   Protections:
   • Text is stored as plain text: values starting with = + - @ cannot
     become spreadsheet formulas (blocks "formula injection").
   • Lengths capped, control characters removed, empty names rejected.
   • Trap field: bots that fill the hidden "website" field are ignored.
   • Session must be a real one: the title must appear in the live
     config.js (checked once per 10 min; if the site can't be reached,
     the sign-up is accepted rather than lost).
   • Same name for the same session is recorded only once.
   • At most MAX_PER_HOUR sign-ups per hour in total (stops floods from
     exhausting the script's daily quota).
   ===================================================================== */

var SITE_CONFIG_URL = "https://percygonzalo27.github.io/lsd-info/config.js";
var MAX_PER_HOUR = 60;
var MAX_NAME = 80, MAX_TITLE = 200, MAX_DATE = 60;

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    var p = (e && e.parameter) || {};
    if (p.website) return ok_();                              // trap field filled → bot

    var name  = clean_(p.name,  MAX_NAME);
    var title = clean_(p.title, MAX_TITLE);
    var date  = clean_(p.date,  MAX_DATE);
    if (!name || !title) return ok_();

    if (!underHourlyLimit_()) return ok_();
    if (!isKnownSession_(title)) return ok_();

    var sheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(["Timestamp", "Session", "Date", "Name"]);
      sheet.getRange("A1:D1").setFontWeight("bold");
    }
    if (alreadySignedUp_(sheet, name, title)) return ok_();

    var row = sheet.getLastRow() + 1;
    var cells = sheet.getRange(row, 1, 1, 4);
    cells.setNumberFormats([["yyyy-mm-dd hh:mm:ss", "@", "@", "@"]]);   // @ = plain text
    cells.setValues([[new Date(), safe_(title), safe_(date), safe_(name)]]);
  } catch (err) {
    Logger.log(err);
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
  return ok_();
}

function doGet(e) {
  return ContentService.createTextOutput("LSD attendance endpoint is running.");
}

/* ---------- helpers ---------- */
function ok_() { return ContentService.createTextOutput("ok"); }

/* Trim, drop control characters, collapse spaces, cap length. */
function clean_(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, max);
}

/* Belt and braces: even in a plain-text cell, never start with a formula character. */
function safe_(v) { return /^[=+\-@]/.test(v) ? "'" + v : v; }

function underHourlyLimit_() {
  var cache = CacheService.getScriptCache();
  var key = "n_" + Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyyMMddHH");
  var n = Number(cache.get(key) || 0);
  if (n >= MAX_PER_HOUR) return false;
  cache.put(key, String(n + 1), 3600);
  return true;
}

/* The session title must be one of the titles in the live config.js. */
function isKnownSession_(title) {
  var cache = CacheService.getScriptCache();
  var list = cache.get("titles");
  if (list === null) {
    try {
      var res = UrlFetchApp.fetch(SITE_CONFIG_URL, { muteHttpExceptions: true });
      if (res.getResponseCode() !== 200) return true;           // site unreachable → don't lose sign-ups
      var titles = [], re = /title:\s*"((?:[^"\\]|\\.)*)"/g, m, src = res.getContentText();
      while ((m = re.exec(src))) if (m[1]) titles.push(m[1].replace(/\\"/g, '"').toLowerCase());
      list = JSON.stringify(titles);
      cache.put("titles", list, 600);
    } catch (err) { return true; }
  }
  return JSON.parse(list).indexOf(title.toLowerCase()) !== -1;
}

function alreadySignedUp_(sheet, name, title) {
  var last = sheet.getLastRow();
  if (last < 2) return false;
  var rows = sheet.getRange(2, 2, last - 1, 3).getDisplayValues();   // Session, Date, Name
  var n = name.toLowerCase(), t = title.toLowerCase();
  for (var i = 0; i < rows.length; i++) {
    var rt = String(rows[i][0]).replace(/^'/, "").toLowerCase();
    var rn = String(rows[i][2]).replace(/^'/, "").toLowerCase();
    if (rt === t && rn === n) return true;
  }
  return false;
}
