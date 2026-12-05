/**
 * PETPOOJA CALL DESK v6 — Apps Script bridge (Firestore ⇄ Google Sheet)
 *
 * The app (Netlify) talks to Firebase directly, in realtime. This script runs every minute in the background:
 *   - copies new / changed calls into the main tab "****" (format unchanged, Comments never touched)
 *   - sends the main tab's dropdown lists + manually-entered open numbers to Firebase (meta/lists, meta/manualOpen)
 *   - timers: call not started in ACCEPT_MIN → back to queue; idle callers → Away; overdue callbacks → manager alert
 *   - removes old closed calls from Firebase. No emails: people get their updates inside the app.
 *
 * v6 keeps Firebase inside the FREE plan: timers run every 2 min in office hours and every 30 min outside them,
 * only callers are read, presence is read only for available callers, and lists are written only when they change.
 * Rules (accept / idle minutes, office hours) come from the app's Settings tab (meta/settings), so no code edit is needed.
 *
 * It uses YOUR Google account (the script owner) to reach Firestore, so the owner must be Editor on the Firebase project.
 * No web-app deployment is needed any more; only the time triggers that setup() creates.
 */

// ===================== CONFIG =====================
const CONFIG = {
  FIREBASE_PROJECT_ID: '****',      // Firebase console → Project settings → Project ID
  FIREBASE_API_KEY: '****',   // same Web API key as the app; only used to check who sends a backup call
  SPREADSHEET_ID: 'PASTE_YOUR_SHEET_ID',   // the ID from the Google Sheet's URL (…/spreadsheets/d/<ID>/edit). Not kept in the repo
  MAIN_SHEET: '****',
  OWNER: '',                                     // optional: always admin. Blank = whoever runs setup
  // Status labels exactly as in the main tab's "Status" dropdown
  ST_OPEN: 'OPEN', ST_CALLBACK: 'Call back', ST_NOT_ANSWERING: 'Not Answering', ST_UNREACHABLE: 'Not Answering',
  ST_DONE_DEFAULT: 'CLOSED AND POS ENTRY UPDATED',
  OPEN_LIKE: ['OPEN', 'Call back', 'Not Answering'],   // manual rows with these statuses block a new call for the same number
  MANUAL_DUP_DAYS: 7,
  // acceptMin, idleMin, maxReschedules and office hours are read from the app's Settings (meta/settings)
  OVERDUE_ALERT_MIN: 15,
  KEEP_DAYS: 60,            // closed calls older than this are removed from Firebase (the main tab keeps them)
  AUDIT_KEEP_DAYS: 365,
  PROTECT_ROWS: true,
  APP_URL: 'https://****.netlify.app',
  MAIL_NAME: 'Hardware Team · Call Desk',   // sender name on welcome mails (sent from the desk Gmail through the mail relay)
  WELCOME_PER_DAY: 60,      // the desk Gmail can send ~100 mails a day in total (Request Desk + attendance share it), so welcome mails are spread out
       // rows written by Call Desk can be changed or deleted only by admins (manual rows, empty rows and Comments stay open)
  FILES_FOLDER: 'Call Desk files',   // photos / videos / files attached to calls, private in this account's Drive (shared with nobody)
  FILE_MAX_MB: { image: 10, video: 25, other: 10 }, FILES_PER_CALL: 8,     // audit-log entries are kept one year
  CHAT_WEBHOOK: ''          // optional Google Chat space webhook for manager alerts (managers also get them in the app)
};
const MAIN_COLS = { date: 'date', person: 'name of person', source: 'raised person', issue: 'issue mention',
  phone: 'customer no', org: 'org details', working: 'working on', concern: 'concern', status: 'status', remark: 'remark' };
const OPEN = ['NEW', 'ASSIGNED', 'IN_CALL', 'CALLBACK'];

// ===================== SETUP =====================
/** Run once (and after every code update). Safe to run again. */
function setup() {
  needFirestorePermission_();
  const me = low_(CONFIG.OWNER || Session.getActiveUser().getEmail());
  fsQuery_('users', [], 1);                        // fails here with a clear message if the owner has no Firestore access
  const report = [];
  // 1) users: copy from the old CD_Users / CD_Agents tab the first time
  const existing = fsQuery_('users', []);
  if (!existing.length) {
    const old = ss_().getSheetByName('CD_Users') || ss_().getSheetByName('CD_Agents');
    if (old) {
      const t = table_(old);
      t.rows.filter(r => r.Email).forEach(r => {
        const email = low_(r.Email);
        fsSet_('users/' + email, { email, name: String(r.Name || email.split('@')[0]), role: normRole_(r.Role),
          teams: String(r.Team || '').split(',').map(s => s.trim()).filter(Boolean), active: truthy_(r.Active),
          available: false, activeCount: 0, lastAssignedAt: null, lastSeen: null, photo: String(r.Photo || '') });
      });
      report.push('Copied ' + t.rows.filter(r => r.Email).length + ' users from ' + old.getName());
    }
  }
  if (me) {
    const u = fsGet_('users/' + me);
    if (!u) fsSet_('users/' + me, { email: me, name: me.split('@')[0], role: 'admin', teams: [], active: true, available: false, activeCount: 0, photo: '' });
    else if (u.data.role !== 'admin' || u.data.active !== true) fsPatch_('users/' + me, { role: 'admin', active: true });
    report.push(me + ' is admin');
  }
  // 2) open calls from the old CD_Tickets tab (first time only)
  if (!fsQuery_('tickets', [], 1).length) {
    const oldT = ss_().getSheetByName('CD_Tickets');
    if (oldT) {
      const t = table_(oldT); let n = 0;
      t.rows.filter(r => r.ID && OPEN.indexOf(r.Status) > -1).forEach(r => {
        const back = r.Status === 'ASSIGNED' || r.Status === 'IN_CALL' ? (r.CallbackAt ? 'CALLBACK' : 'NEW') : r.Status;   // re-queue in-flight ones
        fsSet_('tickets/' + r.ID, { id: r.ID, createdAt: dt_(r.CreatedAt), requesterEmail: low_(r.RequesterEmail), requesterName: String(r.RequesterName || ''),
          source: String(r.Source || ''), phone: String(r.Phone || ''), org: String(r.Org || ''), priority: r.Priority || 'Normal', notes: String(r.Notes || ''),
          status: back, sheetStatus: '', concern: String(r.Concern || ''), owner: '', activeOwner: '', prefOwner: low_(r.PrefOwner), assignedAt: null,
          startedAt: null, firstCallAt: dt_(r.FirstCallAt), callbackAt: dt_(r.CallbackAt), attempts: Number(r.Attempts || 0), reschedules: Number(r.Reschedules || 0),
          outcome: String(r.Outcome || ''), remark: String(r.Remark || ''), closedAt: null,
          alsoRequested: String(r.AlsoRequested || '').split(',').map(s => low_(s)).filter(Boolean), repeatOf: String(r.RepeatOf || ''),
          alertedAt: null, held: false, picked: false, updatedAt: new Date(), synced: true });
        fsSet_('openPhones/' + r.Phone, { ticketId: r.ID, createdAt: new Date() });
        n++;
      });
      report.push('Moved ' + n + ' open calls to Firebase');
    }
  }
  // 3) dropdown lists + manual open numbers
  cache_().removeAll(['lists', 'maincols', 'manualHash', 'listsPushed', 'settings', 'names', 'ucache2', 'lastTimers']);
  pushMeta_(true);
  // 4) triggers
  ScriptApp.getProjectTriggers().forEach(tr => ScriptApp.deleteTrigger(tr));
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(1).create();
  ScriptApp.newTrigger('purgeOld').timeBased().atHour(2).everyDays(1).inTimezone('Asia/Kolkata').create();
  report.push('Callers\' names must match "Working ON": ' + lists_().working.join(', '));
  return report.join('\n');
}
/** Google now lets people untick single permissions. If the Firestore one was not ticked, this asks for it again. */
function needFirestorePermission_() {
  if (typeof ScriptApp.requireScopes === 'function') ScriptApp.requireScopes(ScriptApp.AuthMode.FULL, ['https://www.googleapis.com/auth/datastore']);
}
/** Diagnostic: shows which permissions this script's Google token really has. Run it if setup says "insufficient authentication scopes". */
function checkAccess() {
  needFirestorePermission_();
  const tok = ScriptApp.getOAuthToken();
  const r = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(tok), { muteHttpExceptions: true });
  const info = JSON.parse(r.getContentText() || '{}');
  const scopes = String(info.scope || '').split(' ').filter(Boolean);
  const hasFs = scopes.some(s => /datastore|cloud-platform/.test(s));
  const out = ['Script runs as: ' + Session.getEffectiveUser().getEmail(),
    'Firestore permission (datastore): ' + (hasFs ? 'YES ✓' : 'NO ✗  → the "Google Cloud Datastore" box was not ticked in Google\'s permission screen (see instructions)'),
    'Permissions on the token:', ...scopes.map(s => '  ' + s)].join('\n');
  console.log(out);
  return out;
}
/** After you have checked everything works on Firebase: removes the old CD_ tabs (the main tab is never touched). */
function cleanupOldTabs() {
  const ss = ss_();
  ['CD_Tickets', 'CD_Users', 'CD_Agents', 'CD_Log', 'CD_Config', 'CD_Archive'].forEach(n => { const s = ss.getSheetByName(n); if (s) ss.deleteSheet(s); });
  return 'Old CD_ tabs removed.';
}
function doGet() { return ContentService.createTextOutput(JSON.stringify({ ok: true, service: 'Petpooja Call Desk bridge', v: 7.13 })).setMimeType(ContentService.MimeType.JSON); }

// ===================== FIRESTORE (REST, as the script owner) =====================
function base_() { return 'https://firestore.googleapis.com/v1/projects/' + CONFIG.FIREBASE_PROJECT_ID + '/databases/(default)/documents'; }
function fsReq_(method, url, payload) {
  const r = UrlFetchApp.fetch(url, { method, contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, payload: payload ? JSON.stringify(payload) : undefined });
  const code = r.getResponseCode(), body = r.getContentText();
  if (code === 404 && method === 'get') return null;
  if (code === 403 || (code === 404 && /database/i.test(body))) {
    let msg = body; try { const j = JSON.parse(body); msg = (Array.isArray(j) ? j[0] : j).error.message; } catch (e) { }
    const who = Session.getEffectiveUser().getEmail();
    const hint = /insufficient authentication scopes/i.test(msg) ? 'Replace appsscript.json with the new one (it adds the Firestore permission), save, then run setup again and click Allow.'
      : /has not been used|is disabled|SERVICE_DISABLED/i.test(msg) ? 'Open the link in the message above, click ENABLE, wait 2 minutes, then run setup again.'
      : /does not exist|NOT_FOUND/i.test(msg) ? 'Create the Firestore database first: Firebase console → Firestore Database → Create database (asia-south1).'
      : 'Make sure ' + who + ' is Owner/Editor of the Firebase project "' + CONFIG.FIREBASE_PROJECT_ID + '".';
    throw new Error('Firestore said: ' + msg + '\n→ ' + hint);
  }
  if (code >= 300) { const e = new Error('Firestore ' + code + ': ' + body.slice(0, 300)); e.code = code; throw e; }
  return body ? JSON.parse(body) : {};
}
function enc_(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return isNaN(v.getTime()) ? { nullValue: null } : { timestampValue: v.toISOString() };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(enc_) } };
  if (typeof v === 'object') { const f = {}; Object.keys(v).forEach(k => f[k] = enc_(v[k])); return { mapValue: { fields: f } }; }
  return { stringValue: String(v) };
}
function dec_(v) {
  if (!v) return null;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return new Date(v.timestampValue);
  if ('stringValue' in v) return v.stringValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(dec_);
  if ('mapValue' in v) { const o = {}; const f = v.mapValue.fields || {}; Object.keys(f).forEach(k => o[k] = dec_(f[k])); return o; }
  return null;
}
function doc_(d) { const data = {}; const f = d.fields || {}; Object.keys(f).forEach(k => data[k] = dec_(f[k])); return { path: d.name.split('/documents/')[1], updateTime: d.updateTime, data }; }
function fields_(o) { const f = {}; Object.keys(o).forEach(k => f[k] = enc_(o[k])); return f; }
function fsGet_(path) { const d = fsReq_('get', base_() + '/' + path); return d ? doc_(d) : null; }
function fsSet_(path, data) { return fsReq_('patch', base_() + '/' + path, { fields: fields_(data) }); }
function fsPatch_(path, patch) {
  const mask = Object.keys(patch).map(k => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
  return fsReq_('patch', base_() + '/' + path + '?' + mask, { fields: fields_(patch) });
}
/** write objects for a commit; `pre` = updateTime the doc must still have (else the commit fails and nothing is written) */
function wUpdate_(path, patch, pre) {
  const w = { update: { name: 'projects/' + CONFIG.FIREBASE_PROJECT_ID + '/databases/(default)/documents/' + path, fields: fields_(patch) }, updateMask: { fieldPaths: Object.keys(patch) } };
  if (pre) w.currentDocument = { updateTime: pre };
  return w;
}
function wDelete_(path, pre) { const w = { delete: 'projects/' + CONFIG.FIREBASE_PROJECT_ID + '/databases/(default)/documents/' + path }; if (pre) w.currentDocument = { updateTime: pre }; return w; }
/** atomic; returns false if a precondition failed (someone changed the doc in between) */
function fsCommit_(writes) {
  try { fsReq_('post', base_() + ':commit', { writes }); return true; }
  catch (e) { if (e.code === 400 || e.code === 409 || /FAILED_PRECONDITION|ABORTED/.test(e.message)) return false; throw e; }
}
/** reads many docs in one request (1 read per doc); missing docs are skipped */
function fsBatchGet_(paths) {
  if (!paths.length) return [];
  const pre = 'projects/' + CONFIG.FIREBASE_PROJECT_ID + '/databases/(default)/documents/';
  const res = fsReq_('post', base_() + ':batchGet', { documents: paths.map(p => pre + p) }) || [];
  return res.filter(r => r.found).map(r => doc_(r.found));
}
const OPS_ = { '==': 'EQUAL', '!=': 'NOT_EQUAL', '<': 'LESS_THAN', '<=': 'LESS_THAN_OR_EQUAL', '>': 'GREATER_THAN', '>=': 'GREATER_THAN_OR_EQUAL', 'in': 'IN', 'array-contains': 'ARRAY_CONTAINS' };
function fsQuery_(collection, filters, limit) {
  const q = { from: [{ collectionId: collection }] };
  const ff = filters.map(([f, op, v]) => ({ fieldFilter: { field: { fieldPath: f }, op: OPS_[op], value: enc_(v) } }));
  if (ff.length === 1) q.where = ff[0]; else if (ff.length > 1) q.where = { compositeFilter: { op: 'AND', filters: ff } };
  if (limit) q.limit = limit;
  const res = fsReq_('post', base_() + ':runQuery', { structuredQuery: q }) || [];
  return res.filter(r => r.document).map(r => doc_(r.document));
}

// ===================== HELPERS =====================
let SS_ = null, CACHE_ = null;
function ss_() { return SS_ || (SS_ = CONFIG.SPREADSHEET_ID ? SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID) : SpreadsheetApp.getActive()); }
function cache_() { return CACHE_ || (CACHE_ = CacheService.getScriptCache()); }
function table_(sh) {
  const v = sh.getDataRange().getValues(), h = v.shift();
  return { sh, h, rows: v.map(r => { const o = {}; h.forEach((k, j) => o[k] = r[j]); return o; }) };
}
const low_ = s => String(s || '').toLowerCase().trim();
const truthy_ = v => v === true || ['TRUE', 'YES', '1'].indexOf(String(v).toUpperCase()) > -1;
const ts_ = d => { const n = (d instanceof Date) ? d.getTime() : (d ? new Date(d).getTime() : 0); return isFinite(n) ? n : 0; };
const dt_ = d => { const n = ts_(d); return n ? new Date(n) : null; };
const digits10_ = p => String(p || '').replace(/\D/g, '').slice(-10);
function normRole_(r) { r = low_(r); if (r === 'requester') return 'user'; if (r === 'lead') return 'manager'; return ['user', 'caller', 'manager', 'admin'].indexOf(r) > -1 ? r : 'user'; }
function log_(...a) { console.log(a.join(' | ')); }
const fmtIST_ = d => Utilities.formatDate(new Date(d), 'Asia/Kolkata', 'dd-MMM HH:mm');

// ===================== MAIN TAB =====================
function main_() {
  const sh = ss_().getSheetByName(CONFIG.MAIN_SHEET);
  if (!sh) throw new Error('Main tab not found: ' + CONFIG.MAIN_SHEET);
  const hit = cache_().get('maincols');
  if (hit) { const o = JSON.parse(hit); return { sh, col: o.col, lastCol: o.lastCol }; }
  const lastCol = sh.getLastColumn();
  const hdr = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(h => low_(h).replace(/\s+/g, ' '));
  const col = {};
  Object.keys(MAIN_COLS).forEach(k => {
    const i = hdr.findIndex(h => h.indexOf(MAIN_COLS[k]) === 0);
    if (i < 0) {   // say what row 1 actually holds, so the cause is clear from the log
      const row1 = sh.getRange(1, 1, 1, Math.min(lastCol || 1, 8)).getDisplayValues()[0].map(v => '"' + String(v).slice(0, 25) + '"').join(', ');
      throw new Error('Column not found in main tab: "' + MAIN_COLS[k] + '". Row 1 must be the header row (Date, Name Of person, Raised person, Issue…). Row 1 now has: ' + row1
        + '. If someone sorted the sheet or added a row on top: undo it (Ctrl+Z / Version history) so the header is back in row 1.');
    }
    col[k] = i + 1;
  });
  cache_().put('maincols', JSON.stringify({ col, lastCol }), 600);
  return { sh, col, lastCol };
}
function lists_() {
  const hit = cache_().get('lists');
  if (hit) return JSON.parse(hit);
  const m = main_();
  const read = k => {
    try {
      const dv = m.sh.getRange(2, m.col[k]).getDataValidation();
      if (dv && String(dv.getCriteriaType()) === 'VALUE_IN_LIST') return dv.getCriteriaValues()[0].map(String).filter(Boolean);
    } catch (e) { }
    return [];
  };
  const L = { source: read('source'), working: read('working'), concern: read('concern'), status: read('status') };
  cache_().put('lists', JSON.stringify(L), 600);
  return L;
}
function sheetStatus_(tk) {
  if (tk.status === 'DONE') return tk.sheetStatus || CONFIG.ST_DONE_DEFAULT;
  if (tk.status === 'UNREACHABLE') return CONFIG.ST_UNREACHABLE;
  if (tk.status === 'CALLBACK') return tk.outcome === 'NOT_REACHABLE' ? CONFIG.ST_NOT_ANSWERING : CONFIG.ST_CALLBACK;
  return CONFIG.ST_OPEN;
}
function findRow_(m, id) {
  const f = m.sh.createDeveloperMetadataFinder().withKey('cd_ticket').withValue(id).find();
  return f.length ? f[0].getLocation().getRow().getRow() : 0;
}
function lastDataRow_(m) {
  const n = m.sh.getLastRow();
  if (n < 2) return 1;
  const start = Math.max(2, n - 300), cnt = n - start + 1;
  const a = m.sh.getRange(start, m.col.date, cnt, 1).getValues(), p = m.sh.getRange(start, m.col.phone, cnt, 1).getValues();
  for (let i = cnt - 1; i >= 0; i--) if (String(a[i][0]).trim() || String(p[i][0]).trim()) return start + i;
  return start - 1;
}
/** recording links of a call (recs/{id}), only read for calls that have a recording */
function recLine_(tk) {
  if (!(tk.calls || []).some(k => k.hasRec)) return '';
  try { const r = fsGet_('recs/' + tk.id); const l = r && (r.data.calls || []).map(c => c.recording).filter(Boolean); return l && l.length ? '\nRecordings: ' + l.join(' ') : ''; } catch (e) { return ''; }
}
function rowValues_(tk, users) {
  const d = dt_(tk.createdAt) || new Date(); d.setHours(0, 0, 0, 0);
  // "Working ON": while a call is ringing/in progress, the caller holding it; otherwise whoever tried it last
  const live = tk.status === 'ASSIGNED' || tk.status === 'IN_CALL';
  const who = live ? (tk.owner || tk.lastCaller) : (tk.lastCaller || tk.owner || tk.prefOwner), nm = e => (users[e] && users[e].name) || String(e || '').split('@')[0];
  return { date: d, person: tk.requesterName || '', source: tk.source || '', issue: tk.notes || '', phone: tk.phone || '', org: tk.org || '',
    working: who ? nm(who) : '', concern: tk.concern || '', status: sheetStatus_(tk), remark: String(tk.remark || '') + recLine_(tk) };
}
/** text typed by people must never run as a sheet formula (e.g. =IMAGE("https://…"&A2) could send sheet data out) */
const safeCell_ = v => (typeof v === 'string' && /^[=+\-@]/.test(v)) ? "'" + v : v;
function writeCells_(m, row, set) {
  const cols = Object.keys(set).map(k => m.col[k]);
  const lo = Math.min.apply(null, cols), hi = Math.max.apply(null, cols);
  const rg = m.sh.getRange(row, lo, 1, hi - lo + 1), vals = rg.getValues()[0];
  Object.keys(set).forEach(k => vals[m.col[k] - lo] = safeCell_(set[k]));
  rg.setValues([vals]);                         // one write; Comments is outside this span
}
const DEF_ = { acceptMin: 5, offlineMin: 3, maxReschedules: 3, office: { start: '09:00', end: '21:00', days: [1, 2, 3, 4, 5, 6] } };
/** the app's Settings tab (meta/settings), cached 10 min so it costs ~6 reads an hour */
function settings_() {
  const hit = cache_().get('settings');
  if (hit) return JSON.parse(hit);
  let s = {}; try { const d = fsGet_('meta/settings'); s = d ? d.data : {}; } catch (e) { log_('SETTINGS_READ', e); }
  const out = Object.assign({}, DEF_, s, { office: Object.assign({}, DEF_.office, s.office || {}) });
  cache_().put('settings', JSON.stringify(out), 600);
  return out;
}
/** office hours in IST, with 30 min margin each side so late calls still get their timers */
function inOffice_(S) {
  const now = new Date(), day = Number(Utilities.formatDate(now, 'Asia/Kolkata', 'u')) % 7;   // u: 1=Mon..7=Sun → 0=Sun
  const hm = s => { const a = String(s).split(':').map(Number); return a[0] * 60 + (a[1] || 0); };
  const m = Number(Utilities.formatDate(now, 'Asia/Kolkata', 'H')) * 60 + Number(Utilities.formatDate(now, 'Asia/Kolkata', 'm'));
  return (S.office.days || []).indexOf(day) > -1 && m >= hm(S.office.start) - 30 && m < hm(S.office.end) + 30;
}
const toMap_ = docs => { const m = {}; docs.forEach(d => m[d.data.email || d.path.split('/')[1]] = Object.assign({ _t: d.updateTime }, d.data)); return m; };
function usersMap_() { return toMap_(fsQuery_('users', [])); }
function callersMap_() { return toMap_(fsQuery_('users', [['role', '==', 'caller']])); }
/** email → name for the sheet's "Working ON" column (and the backup form's list). v7.13: built from usersCache_, no read of its own */
function namesMap_(force) {
  const U = usersCache_(force), m = {};
  Object.keys(U).forEach(e => m[e] = { name: U[e].name, active: U[e].active, r: String(U[e].role || 'user').charAt(0) });
  const j = JSON.stringify(m), P = PropertiesService.getScriptProperties();
  if (P.getProperty('users') !== j) P.setProperty('users', j);   // for the backup form (Firebase may be down then)
  return m;
}

/** v7.12: "this call changed, the sheet needs it" lives in dirty/{id}, a marker no screen listens to.
 *  Before, the bridge wrote synced:true back on the call itself, and that one write woke every open screen (~20% of all reads). */
const wDirty_ = (id, by) => wUpdate_('dirty/' + id, { at: new Date(), by: by || 'bridge' });
/** copies every changed call into the main tab: calls with a dirty marker, plus calls still marked the old way (synced == false,
 *  from apps opened before the new rules). The old way is checked every 5 min, or every run while such calls keep turning up. */
function syncSheet_(users) {
  const now = Date.now(), P = PropertiesService.getScriptProperties();
  const marks = fsQuery_('dirty', []);
  let legacy = [];
  if (now - Number(cache_().get('legacyAt') || 0) > 5 * 60000 - 20000 || now - Number(P.getProperty('legacyHot') || 0) < 30 * 60000) {
    cache_().put('legacyAt', String(now), 21600);
    legacy = fsQuery_('tickets', [['synced', '==', false]]);
    if (legacy.length) P.setProperty('legacyHot', String(now));
  }
  if (!marks.length && !legacy.length) return 0;
  const byId = {};
  legacy.forEach(d => byId[d.path.split('/')[1]] = { doc: d, legacy: true });
  const need = marks.map(x => x.path.split('/')[1]).filter(id => !byId[id]);
  fsBatchGet_(need.map(id => 'tickets/' + id)).forEach(d => byId[d.path.split('/')[1]] = { doc: d });
  marks.forEach(x => { const id = x.path.split('/')[1]; (byId[id] = byId[id] || {}).mark = x; });
  const items = Object.keys(byId).map(id => byId[id]);
  items.filter(x => !x.doc).forEach(x => fsCommit_([wDelete_(x.mark.path, x.mark.updateTime)]));   // the call was deleted: drop its marker
  const pending = items.filter(x => x.doc);
  if (!pending.length) return 0;
  users = users || namesMap_();
  // a caller added after the names were cached would get no proper name in "Working ON": refresh once
  if (pending.some(x => { const e = x.doc.data.owner || x.doc.data.prefOwner || x.doc.data.lastCaller; return e && !users[e]; })) users = namesMap_(true);
  const m = main_();
  let next = 0, n = 0;
  pending.sort((a, b) => ts_(a.doc.data.createdAt) - ts_(b.doc.data.createdAt)).forEach(x => {
    const d = x.doc, tk = d.data;
    try {
      let row = findRow_(m, tk.id);
      if (!row) {
        next = next ? next + 1 : lastDataRow_(m) + 1; row = next;
        if (row > m.sh.getMaxRows()) m.sh.insertRowsAfter(m.sh.getMaxRows(), 50);
        if (row > 2) {
          const src = m.sh.getRange(row - 1, 1, 1, m.lastCol), dst = m.sh.getRange(row, 1, 1, m.lastCol);
          src.copyTo(dst, SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
          src.copyTo(dst, SpreadsheetApp.CopyPasteType.PASTE_DATA_VALIDATION, false);
        }
        writeCells_(m, row, rowValues_(tk, users));
        m.sh.getRange(row + ':' + row).addDeveloperMetadata('cd_ticket', tk.id);
      } else {
        const v = rowValues_(tk, users);
        if (!v.working) delete v.working;   // never blank out "Working ON" (e.g. a Not Answering retry has no caller yet)
        if (!v.concern) delete v.concern;   // nor a concern someone typed in the sheet
        writeCells_(m, row, v);
      }
      // done: remove the marker / flip the old flag, each only if nobody changed it meanwhile (else it is copied again next run)
      const w = [];
      if (x.legacy) w.push(wUpdate_(d.path, { synced: true }, d.updateTime));
      if (x.mark) w.push(wDelete_(x.mark.path, x.mark.updateTime));
      if (w.length) fsCommit_(w);
      n++;
    } catch (e) { log_('SYNC_ERROR', tk.id, e); }
  });
  return n;
}
/** dropdown lists + manual open numbers → Firebase */
/** teams added in the app (Settings -> Team tags) are added to the sheet's "Raised person" dropdown, so rows never show a red warning */
function ensureTeams_() {
  const extra = (settings_().extraTeams || []).map(t => String(t).trim()).filter(Boolean);
  if (!extra.length) return;
  const L = lists_(), have = L.source.map(low_), add = extra.filter(t => have.indexOf(low_(t)) < 0);
  if (!add.length) return;
  const m = main_(), rows = Math.max(1, m.sh.getMaxRows() - 1), rng = m.sh.getRange(2, m.col.source, rows, 1);
  const old = m.sh.getRange(2, m.col.source).getDataValidation();
  const b = old ? old.copy() : SpreadsheetApp.newDataValidation().setAllowInvalid(true);
  rng.setDataValidation(b.requireValueInList(L.source.concat(add), true).build());
  cache_().remove('lists');
  log_('TEAMS_ADDED', add.join(', '));
}
function pushMeta_(force) {
  try { ensureTeams_(); } catch (e) { log_('TEAMS_ADD', e); }
  const L = lists_(), c = CONFIG;
  const notFinal = [c.ST_OPEN, c.ST_CALLBACK, c.ST_NOT_ANSWERING, 'OPEN / CLOSE'].map(low_);
  const lists = { sources: L.source, concerns: L.concern, working: L.working, finalStatuses: L.status.filter(s => notFinal.indexOf(low_(s)) < 0), doneDefault: c.ST_DONE_DEFAULT,
    sheetUrl: ss_().getUrl() + '#gid=' + main_().sh.getSheetId() };
  const lh = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(lists)));
  if (force || PropertiesService.getScriptProperties().getProperty('listsHash') !== lh) {          // written only when a dropdown changes
    fsSet_('meta/lists', Object.assign(lists, { updatedAt: new Date() }));
    PropertiesService.getScriptProperties().setProperty('listsHash', lh);
  }
  const m = main_(), n = m.sh.getLastRow(), phones = {};
  if (n >= 2) {
    const start = Math.max(2, n - 1500), cnt = n - start + 1;
    const lo = Math.min(m.col.date, m.col.phone, m.col.status, m.col.working), hi = Math.max(m.col.date, m.col.phone, m.col.status, m.col.working);
    const V = m.sh.getRange(start, lo, cnt, hi - lo + 1).getValues();
    const openLike = c.OPEN_LIKE.map(low_), since = Date.now() - c.MANUAL_DUP_DAYS * 86400000;
    const ours = {};   // rows written by Call Desk are not "manual"
    m.sh.createDeveloperMetadataFinder().withKey('cd_ticket').find().forEach(md => { try { ours[md.getLocation().getRow().getRow()] = 1; } catch (e) { } });
    V.forEach((r, i) => {
      const ph = digits10_(r[m.col.phone - lo]), st = r[m.col.status - lo], d = r[m.col.date - lo];
      if (ours[start + i] || ph.length !== 10 || openLike.indexOf(low_(st)) < 0 || (ts_(d) && ts_(d) < since)) return;
      phones[ph] = { row: start + i, status: String(st), working: String(r[m.col.working - lo] || '') };
    });
    try { protectRows_(m, ours, n, force); } catch (e) { log_('PROTECT', e); }
  }
  const hash = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(phones)));
  if (force || cache_().get('manualHash') !== hash) { fsSet_('meta/manualOpen', { phones, updatedAt: new Date() }); cache_().put('manualHash', hash, 21600); }
}

// ===================== NOTIFICATIONS =====================
function chat_(text) { if (CONFIG.CHAT_WEBHOOK) try { UrlFetchApp.fetch(CONFIG.CHAT_WEBHOOK, { method: 'post', contentType: 'application/json', payload: JSON.stringify({ text }), muteHttpExceptions: true }); } catch (e) { } }
function managerAlert_(subject, text) { chat_('⚠️ ' + subject + '\n' + text); }   // managers see these in the app too
// ===================== TIMERS (every minute) =====================
function tick() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;                  // previous run still busy
  try {
    const S = settings_(), office = inOffice_(S), now = Date.now();
    const last = Number(cache_().get('lastTimers') || 0), every = office ? 3 : 30;   // minutes between timer runs
    if (cache_().get('quotaOut')) return;             // Firebase daily limit hit: try again in 10 min
    try {
    replayBackup_();                                  // what callers did in backup mode (only when there is any)
    importBackup_();                                  // calls raised in backup mode (only when there are any)
    if (office) syncSheet_();                         // 1 read when nothing is pending
    if (now - last < every * 60000 - 20000) return;
    cache_().put('lastTimers', String(now), 21600);
    if (!office) syncSheet_();
    timers_(S, now);
    pushMeta_(false);
    if (cache_().get('namesTick') !== istDay_()) { namesMap_(true); cache_().put('namesTick', istDay_(), 21600); }   // backup form users, once a day
    } catch (e) { if (isQuota_(e)) { cache_().put('quotaOut', '1', 600); log_('QUOTA_OUT', e); return; } throw e; }
  } finally { lock.releaseLock(); }
}
function timers_(S, now) {
  if (now - Number(cache_().get('lastWel') || 0) > 10 * 60000 - 20000) { cache_().put('lastWel', String(now), 21600); try { welcomeTick_(); } catch (e) { if (isQuota_(e)) throw e; log_('WELCOME', e); } }
  if (inOffice_(S) && now - Number(cache_().get('lastFu') || 0) > 10 * 60000 - 20000) { cache_().put('lastFu', String(now), 21600); try { followUps_(S, now); } catch (e) { if (isQuota_(e)) throw e; log_('FOLLOWUPS', e); } }
  const users = callersMap_();                        // callers only (one read each)
  const active = fsQuery_('tickets', [['status', 'in', ['ASSIGNED', 'IN_CALL']]]);
  const avail = Object.keys(users).filter(e => users[e].available && users[e].active);
  const seen = {}; fsBatchGet_(avail.map(e => 'presence/' + e)).forEach(d => seen[d.path.split('/')[1]] = ts_(d.data.lastSeen));
  const release = (d, why, extraUser) => {          // back to the queue, only if nobody touched the call meanwhile
    const tk = d.data, u = users[tk.owner], back = tk.callbackAt ? 'CALLBACK' : 'NEW';
    const w = [wUpdate_(d.path, { status: back, owner: '', activeOwner: '', assignedAt: null, held: false, picked: false, alertDue: back === 'CALLBACK' ? tk.callbackAt : null, updatedAt: new Date() }, d.updateTime), wDirty_(tk.id)];   // v7.12: the sheet hears it through the marker
    if (u) w.push(wUpdate_('users/' + tk.owner, Object.assign({ activeCount: Math.max(0, (u.activeCount || 0) - 1) }, extraUser || {})));
    if (fsCommit_(w)) { if (u) { u.activeCount = Math.max(0, (u.activeCount || 0) - 1); Object.assign(u, extraUser || {}); } tk.status = 'RELEASED'; log_(why, tk.id); return true; }
    return false;
  };
  // 1) rang for acceptMin (while the caller was Available) without "Start call" → queue + caller Away
  active.filter(d => d.data.status === 'ASSIGNED').forEach(d => {
    const tk = d.data, u = users[tk.owner];
    if (!u || !u.available) { if (!tk.held && u) release(d, 'RELEASE_OWNER_AWAY'); return; }   // manager-assigned calls wait for an Away caller
    const since = Math.max(ts_(tk.assignedAt), ts_(u.availableSince));
    if (now - since > S.acceptMin * 60000 && release(d, 'RELEASE_NOT_STARTED', { available: false, awayReason: 'Missed call', awaySince: new Date() }))
      chat_('⏱️ ' + (u.name || tk.owner) + ' did not start ' + tk.id + ' within ' + S.acceptMin + ' min. Sent back to the queue, caller set Away.');
  });
  // 2) app closed (no heartbeat for offlineMin) → Offline; never while on a call. Opening the app makes them available again.
  avail.forEach(e => {
    const u = users[e];
    if (!u.available || active.some(d => d.data.owner === e && d.data.status === 'IN_CALL')) return;
    if (now - Math.max(seen[e] || 0, ts_(u.availableSince)) < Math.max(S.offlineMin || 3, 10) * 60000 + 30000) return;   // 10 min: a closed tab is reopened by the Connector within 30 s, so only a closed Chrome / sleeping PC counts   // the app writes presence every 3 min
    active.filter(d => d.data.owner === e && d.data.status === 'ASSIGNED' && !d.data.held).forEach(d => release(d, 'RELEASE_OFFLINE'));
    fsPatch_('users/' + e, { available: false, awayReason: 'Offline', awaySince: new Date(seen[e] || now) }); u.available = false; log_('AUTO_OFFLINE', e);
  });
  // 3) keep every caller's call counter exactly right (self-healing)
  Object.keys(users).forEach(e => {
    const u = users[e], real = active.filter(d => d.data.owner === e && d.data.status !== 'RELEASED').length;
    if ((u.activeCount || 0) !== real) fsCommit_([wUpdate_('users/' + e, { activeCount: real }, u._t)]);
  });
  // 4) chat alerts (only if a Chat webhook is set; managers already see these in the app). Reads only overdue calls.
  if (CONFIG.CHAT_WEBHOOK) fsQuery_('tickets', [['alertDue', '<', new Date(now - CONFIG.OVERDUE_ALERT_MIN * 60000)]]).forEach(d => {
    const tk = d.data; if (tk.status !== 'CALLBACK') return;
    managerAlert_('Callback overdue: ' + tk.id, tk.phone + ' ' + (tk.org || '') + ' — was due ' + fmtIST_(tk.callbackAt) + '. No caller picked it up.' +
      ((tk.reschedules || 0) > S.maxReschedules ? '\nRescheduled ' + tk.reschedules + ' times.' : ''));
    fsCommit_([wUpdate_(d.path, { alertDue: null, alertedAt: new Date() })]);
  });
}

/** Today's numbers (run by hand from the editor; nothing is emailed). */
function dailySummary() {
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  const users = namesMap_(), nm = e => (users[e] && users[e].name) || String(e || '').split('@')[0];
  const raised = fsQuery_('tickets', [['createdAt', '>=', t0]]).map(d => d.data), closed = fsQuery_('tickets', [['closedAt', '>=', t0]]).map(d => d.data);
  const open = fsQuery_('tickets', [['status', 'in', OPEN]]).length;
  const frt = raised.filter(r => r.firstCallAt).map(r => (ts_(r.firstCallAt) - ts_(r.createdAt)) / 60000);
  const avg = frt.length ? Math.round(frt.reduce((a, b) => a + b, 0) / frt.length) : '-';
  const dup = raised.reduce((s, r) => s + (r.alsoRequested || []).length, 0);
  const by = (arr, f) => arr.reduce((m, r) => { const k = f(r); m[k] = (m[k] || 0) + 1; return m; }, {});
  const tbl = o => '<table border=1 cellpadding=4>' + Object.keys(o).sort((a, b) => o[b] - o[a]).map(k => `<tr><td>${k}</td><td>${o[k]}</td></tr>`).join('') + '</table>';
  const html = `<h2>Call Desk — ${Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd MMM yyyy')}</h2>
  <p>Raised: <b>${raised.length}</b> · Repeat numbers: ${raised.filter(r => r.repeatOf).length} · Same number raised again: <b>${dup}</b><br>
  Closed: <b>${closed.length}</b> (Unreachable ${closed.filter(r => r.status === 'UNREACHABLE').length}) · Avg time to first call: <b>${avg} min</b> · Still open: <b>${open}</b></p>
  <h3>By team</h3>${tbl(by(raised, r => r.source || '-'))}
  <h3>Raised by (excluding repeats)</h3>${tbl(by(raised.filter(r => !r.repeatOf), r => r.requesterName))}
  <h3>Closed by caller</h3>${tbl(by(closed, r => nm(r.owner)))}
  <h3>Concern</h3>${tbl(by(closed, r => r.concern || '-'))}`;
  return html;   // run by hand if you want today's numbers in the log; nothing is emailed
}

/** keeps Firebase small: closed + synced calls older than KEEP_DAYS are deleted there (the main tab keeps them) */
function purgeOld() {
  const cutoff = new Date(Date.now() - CONFIG.KEEP_DAYS * 86400000);
  const dirtyIds = {}; fsQuery_('dirty', []).forEach(d => dirtyIds[d.path.split('/')[1]] = 1);   // v7.12: not yet in the sheet → keep
  const old = fsQuery_('tickets', [['closedAt', '<', cutoff]]).filter(d => d.data.synced !== false && !dirtyIds[d.path.split('/')[1]] && OPEN.indexOf(d.data.status) < 0 && !d.data.fuFor && !d.data.upd);   // pending follow-ups / update requests stay
  for (let i = 0; i < old.length; i += 200) fsCommit_(old.slice(i, i + 200).map(d => wDelete_(d.path, d.updateTime)));
  for (let i = 0; i < old.length; i += 200) fsCommit_(old.slice(i, i + 200).map(d => wDelete_('recs/' + d.path.split('/')[1])));   // deleting a missing doc is fine
  old.forEach(d => (d.data.files || []).forEach(f => { try { const file = DriveApp.getFileById(f.id); if (String(file.getDescription() || '').indexOf('Call Desk ' + d.path.split('/')[1] + ' ') === 0) file.setTrashed(true); } catch (e) { } }));   // attached files go with the call
  const day = Utilities.formatDate(new Date(Date.now() - 7 * 86400000), 'Asia/Kolkata', 'yyMMdd');
  fsQuery_('counters', []).filter(d => d.path.split('/')[1] < day).forEach(d => fsCommit_([wDelete_(d.path)]));
  const aOld = fsQuery_('audit', [['at', '<', new Date(Date.now() - CONFIG.AUDIT_KEEP_DAYS * 86400000)]]);   // the app cannot delete audit entries; only this job can
  for (let i = 0; i < aOld.length; i += 200) fsCommit_(aOld.slice(i, i + 200).map(d => wDelete_(d.path)));
  return old.length;
}


// ===================== WELCOME MAILS (from the desk Gmail through the Request Desk mail relay) =====================
// Script properties: RELAY_URL and RELAY_KEY: the same values as in the Request Desk / attendance scripts.
// New users added in Call Desk with "Send welcome mail" get welcome:'pending'; this sends them in small batches
// (max WELCOME_PER_DAY a day), marks them 'sent', and after 3 failed tries 'failed' (the admin can press Resend).
function sendTeamMail_(to, subject, text, html) {
  const P = PropertiesService.getScriptProperties(), url = P.getProperty('RELAY_URL'), key = P.getProperty('RELAY_KEY'), name = CONFIG.MAIL_NAME;
  if (!url || !key) { MailApp.sendEmail({ to, subject, body: text, htmlBody: html, name, noReply: true }); return 'noreply'; }
  const mail = JSON.stringify({ ts: Date.now(), nonce: Utilities.getUuid(), to, cc: '', replyTo: '', name, subject, body: text, htmlBody: html, att: [] });
  const sig = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(mail, key));
  let last = '';
  for (let i = 0; i < 2; i++) {                                  // one retry; never falls back to the owner's own address
    try {
      const r = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', payload: JSON.stringify({ mail, sig }), muteHttpExceptions: true, followRedirects: true });
      const x = JSON.parse(r.getContentText()); if (x.ok) return 'relay';
      last = x.error || ('HTTP ' + r.getResponseCode()); if (/signature|recipients|set up/i.test(last)) break;
    } catch (err) { last = String(err); }
  }
  throw new Error('Relay failed: ' + last);
}
const ROLE_TXT_ = {
  user: ['raise customer call-backs for the hardware team', [
    'Open Call Desk and sign in with your <b>@petpooja.com</b> Google account.',
    'Tap <b>+</b> (Raise a call): customer number, organisation and the issue. You can add a photo or video too.',
    'That is all. A caller picks it up; you see who is calling and what happened under <b>Requests</b>.',
    'Tap your photo (top right) → <b>📲 Notifications on this device</b> to get updates even when Call Desk is closed.']],
  caller: ['take customer call-backs', [
    'Open Call Desk on your work PC and sign in with your <b>@petpooja.com</b> Google account.',
    'Press <b>⚙ Setup</b> and finish the checklist: it installs the Connector so calls ring and dial by themselves.',
    'Set yourself <b>Available</b>. A call rings for you; start it, talk, write the remark and close it.',
    'Your history, follow-ups and "Call again" are under <b>My history</b>.']],
  manager: ['see the team live and step in when needed', [
    'Open Call Desk and sign in with your <b>@petpooja.com</b> Google account.',
    'The <b>Team</b> board shows who is free, who is on a call, the queue and SLA, live.',
    'Assign or take over any call, and see every number in <b>Reports</b> (download as CSV).',
    'Turn on notifications from your profile menu to hear when an update is asked or a follow-up is missed.']]
};
function welcomeHtml_(u) {
  const r = ROLE_TXT_[u.role] || ROLE_TXT_[u.role === 'admin' ? 'manager' : 'user'], first = String(u.name || '').split(' ')[0] || 'there', teams = (u.teams || []).join(', ');
  const esc = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return '<div style="background:#f4f4f5;padding:28px 12px;font-family:Arial,Helvetica,sans-serif;color:#18181b">'
    + '<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:18px;overflow:hidden;border:1px solid #e4e4e7">'
    + '<div style="background:#0b0b0c;color:#fff;padding:22px 26px"><div style="font-size:13px;opacity:.7">Petpooja Hardware Team</div><div style="font-size:24px;font-weight:800;margin-top:4px">📞 Welcome to Call Desk</div></div>'
    + '<div style="padding:24px 26px;font-size:15px;line-height:1.55">'
    + '<p style="margin:0 0 12px">Hi ' + esc(first) + ',</p>'
    + '<p style="margin:0 0 16px">You now have access to <b>Call Desk</b> as <b>' + esc(u.role) + '</b>' + (teams ? ' for <b>' + esc(teams) + '</b>' : '') + '. Use it to ' + r[0] + ': no more chasing in the WhatsApp group.</p>'
    + '<ol style="margin:0 0 20px;padding-left:20px">' + r[1].map(x => '<li style="margin:0 0 8px">' + x + '</li>').join('') + '</ol>'
    + '<p style="margin:0 0 22px;text-align:center"><a href="' + CONFIG.APP_URL + '" style="display:inline-block;background:#D6204A;color:#fff;text-decoration:none;font-weight:700;padding:13px 26px;border-radius:999px">Open Call Desk</a></p>'
    + '<p style="margin:0;font-size:13px;color:#71717a">Tip: on the phone, open the link in Chrome → ⋮ → <b>Add to Home screen</b> so it opens like an app. Questions? Just reply to this mail.</p>'
    + '</div></div><div style="text-align:center;font-size:11px;color:#a1a1aa;margin-top:12px">Sent by the Call Desk bridge of the Petpooja Hardware Team</div></div>';
}
function welcomeTick_() {
  const pend = fsQuery_('users', [['welcome', '==', 'pending']]); if (!pend.length) return 0;
  const day = istDay_(), ck = 'welDay_' + day, sentToday = Number(PropertiesService.getScriptProperties().getProperty(ck) || 0);
  let n = 0;
  for (const d of pend) {
    if (sentToday + n >= CONFIG.WELCOME_PER_DAY || n >= 15) break;
    const u = d.data, email = d.path.split('/')[1];
    if (u.active !== true) { fsPatch_(d.path, { welcome: '' }); continue; }
    try {
      const how = sendTeamMail_(email, 'Welcome to Call Desk, ' + (String(u.name || '').split(' ')[0] || 'there'),
        'You now have access to Call Desk (' + u.role + '). Open ' + CONFIG.APP_URL + ' and sign in with your Petpooja Google account.', welcomeHtml_(u));
      fsPatch_(d.path, { welcome: 'sent', welcomeAt: new Date(), welcomeVia: how }); n++;
    } catch (e) {
      const t = (u.welcomeTries || 0) + 1; fsPatch_(d.path, t >= 3 ? { welcome: 'failed', welcomeTries: t, welcomeErr: String(e.message || e).slice(0, 200) } : { welcomeTries: t });
      log_('WELCOME_FAIL', email, e); if (/quota|limit|Service invoked too many/i.test(String(e))) break;
    }
  }
  if (n) PropertiesService.getScriptProperties().setProperty(ck, String(sentToday + n));
  return n;
}
/** Run once from the editor after adding RELAY_URL and RELAY_KEY: sends YOU a sample welcome mail. */
function checkWelcome() {
  const me = Session.getEffectiveUser().getEmail();
  const how = sendTeamMail_(me, 'Welcome to Call Desk (test)', 'Test', welcomeHtml_({ name: 'Test User', role: 'user', teams: ['BD Group'] }));
  console.log(how === 'relay' ? 'OK: sent from the desk Gmail through the relay. Check your inbox.' : 'RELAY_URL / RELAY_KEY not set: it went from ****@petpooja.com.');
}

// ===================== SHEET LOCK: Call Desk rows are admin-only =====================
// One protection on the main tab. Left open for everyone: rows typed by hand, all empty rows below the data, and the
// Comments column (and any column after Remark). Call Desk rows and the header can be edited / deleted only by admins.
// Runs with the 3-minute timers and does work only when rows were added or once a day (to pick up admin changes).
function protectRows_(m, ours, n, force) {
  if (!CONFIG.PROTECT_ROWS) return;
  const sh = m.sh, maxR = sh.getMaxRows(), maxC = sh.getMaxColumns(), free = [];
  let st = 0;
  for (let r = 2; r <= n; r++) { if (!ours[r]) { if (!st) st = r; } else if (st) { free.push([st, r - 1]); st = 0; } }
  if (st) free.push([st, n]);
  const P = PropertiesService.getScriptProperties(), key = istDay_() + JSON.stringify([free, n, maxR, maxC, m.col.remark]);
  if (!force && P.getProperty('protKey') === key) return;
  const me = Session.getEffectiveUser().getEmail().toLowerCase();
  const admins = fsQuery_('users', [['role', '==', 'admin']]).filter(d => d.data.active === true).map(d => d.path.split('/')[1].toLowerCase());
  const p = sh.getProtections(SpreadsheetApp.ProtectionType.SHEET)[0] || sh.protect();
  p.setDescription('Call Desk: rows made by Call Desk can be changed or deleted only by admins');
  const open = free.map(([a, b]) => sh.getRange(a, 1, b - a + 1, maxC));
  if (n < maxR) open.push(sh.getRange(n + 1, 1, maxR - n, maxC));                                       // new rows typed by hand
  if (m.col.remark < maxC) open.push(sh.getRange(2, m.col.remark + 1, maxR - 1, maxC - m.col.remark));    // Comments (and later columns)
  p.setUnprotectedRanges(open);
  const want = admins.concat(me), have = p.getEditors().map(u => u.getEmail().toLowerCase());
  const drop = have.filter(e => want.indexOf(e) < 0 && e !== me), add = want.filter(e => have.indexOf(e) < 0);
  if (drop.length) p.removeEditors(drop);
  if (add.length) p.addEditors(add);
  if (p.canDomainEdit()) p.setDomainEdit(false);
  P.setProperty('protKey', key);
  log_('PROTECT', (n - 1) + ' rows, ' + free.length + ' hand-typed blocks open, editors: ' + want.join(', '));
}

// ===================== NOTIFICATIONS: push to phone / PC (Firebase Cloud Messaging, free on every plan) =====================
// The app tells the bridge "something happened on call X"; the bridge reads the call itself, decides who to tell and what to say
// (so nobody can send made-up messages), and sends a push to every device those people turned notifications on for.
/** the people list (name, role, rights, push devices). v7.13: the full list (~90 docs) was read every 15 min. Now it is read again only when
 *  meta/names changed (the admin's app rewrites that one doc whenever a user changes; checked every 15 min for 1 read), and at the latest
 *  every 2 hours. force = read now (e.g. a caller the list does not know yet turned up). */
function usersCache_(force) {
  const now = Date.now(); let c = null;
  try { c = JSON.parse(cache_().get('ucache2') || 'null'); } catch (e) { c = null; }
  const save = () => { try { cache_().put('ucache2', JSON.stringify(c), 21600); } catch (e) { } };
  if (c && c.U && !force && now - c.at < 2 * 3600000) {
    if (now - (c.chk || 0) < 15 * 60000) return c.U;
    let st = null; try { const nm = fsGet_('meta/names'); st = nm ? nm.updateTime : ''; } catch (e) { if (isQuota_(e)) throw e; }
    if (st !== null && st === c.st) { c.chk = now; save(); return c.U; }
  }
  let st = ''; try { const nm = fsGet_('meta/names'); st = nm ? nm.updateTime : ''; } catch (e) { if (isQuota_(e)) throw e; }
  const U = {}; fsQuery_('users', []).forEach(d => { const u = d.data; U[d.path.split('/')[1]] = { name: u.name || '', role: u.role || '', teams: u.teams || [], perms: u.perms || {}, active: u.active === true, push: (u.push || []).map(x => x.t).filter(Boolean) }; });
  c = { U, at: now, chk: now, st }; save();
  return U;
}
/** who should hear about a call: its caller, every admin, and managers of the call's team (a manager with no team tags covers all teams) */
function watchers_(tk, U) {
  // a call nobody has → the callers Available right now (managers only if nobody is free);
  // a call with a caller (or closed) → that caller + managers of its team + main managers + admins
  const out = {}, cl = tk.owner || tk.lastCaller || (tk.fu && tk.fu.by) || '', OPEN_ = ['NEW', 'ASSIGNED', 'IN_CALL', 'CALLBACK'];
  const mgrs = () => Object.keys(U).forEach(e => { const u = U[e]; if (!u.active) return;
    if (u.role === 'admin' || u.role === 'head') out[e] = 1;
    else if (u.role !== 'caller' && permOf_(u, 'board', ['manager', 'head', 'admin']) && (!u.teams.length || u.teams.indexOf(tk.source) > -1)) out[e] = 1; });
  if (OPEN_.indexOf(tk.status) > -1 && !tk.owner) {
    const C = callersMap_(); Object.keys(C).forEach(e => { if (C[e].active && C[e].available) out[e] = 1; });
    if (!Object.keys(out).length) mgrs();
  } else { if (cl) out[cl] = 1; mgrs(); }
  return Object.keys(out);
}
/** managers of the call's team + main managers + admins (escalations) */
function managersOf_(tk, U) { return Object.keys(U).filter(e => { const u = U[e]; return u.active && (u.role === 'admin' || u.role === 'head' || (u.role === 'manager' && (!u.teams.length || u.teams.indexOf(tk.source) > -1))); }); }
const raisers_ = tk => [tk.requesterEmail].concat(tk.alsoRequested || []).filter(Boolean);
function sendPush_(emails, msg) {
  const U = usersCache_(), jobs = [], seen = {};
  emails.forEach(e => { if (seen[e] || !U[e] || !U[e].active || !permOf_(U[e], 'alerts', ['user', 'caller', 'manager', 'head', 'admin'])) return; seen[e] = 1;   // admin took away "Get alerts" → no push
    U[e].push.forEach(t => jobs.push({ e, t, req: { url: 'https://fcm.googleapis.com/v1/projects/' + CONFIG.FIREBASE_PROJECT_ID + '/messages:send', method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      payload: JSON.stringify({ message: { token: t, webpush: { headers: { Urgency: 'high', TTL: '86400' }, data: { title: String(msg.title).slice(0, 120), body: String(msg.body || '').slice(0, 300), tag: String(msg.tag || 'calldesk'), url: String(msg.url || './') } } } }) } })); });
  if (!jobs.length) return 0;
  const res = UrlFetchApp.fetchAll(jobs.map(j => j.req)), dead = {};
  let sent = 0;
  res.forEach((r, i) => { const c = r.getResponseCode(), t = r.getContentText();
    if (c < 300) sent++; else if (c === 404 || /UNREGISTERED|registration-token-not-registered|not a valid FCM/i.test(t)) (dead[jobs[i].e] = dead[jobs[i].e] || []).push(jobs[i].t);
    else log_('PUSH_FAIL', c, t.slice(0, 200)); });
  Object.keys(dead).forEach(e => { try { const d = fsGet_('users/' + e); if (d) fsPatch_('users/' + e, { push: (d.data.push || []).filter(x => dead[e].indexOf(x.t) < 0) }); } catch (x) { } });
  if (Object.keys(dead).length) cache_().remove('ucache2');
  return sent;
}
const who_ = (U, e) => (U[e] && U[e].name) || String(e || '').split('@')[0];
function notify_(b, email) {
  if (b.event === 'reg') { cache_().remove('ucache2'); return { ok: true }; }   // someone just turned notifications on
  if (b.event === 'test') { cache_().remove('ucache2'); const n = sendPush_([email], { title: '✅ Call Desk test', body: 'Push notifications work on this device.', tag: 'cd-test', url: './' }); return { ok: true, sent: n }; }
  const id = String(b.ticketId || '');
  if (!/^GC-[0-9]{6}-[0-9]{3,4}$/.test(id)) return { ok: false, error: 'Unknown call.' };
  const rk = 'nrate_' + email, used = Number(cache_().get(rk) || 0);
  if (used >= 60) return { ok: false, error: 'Too many notifications in a short time.' };
  cache_().put(rk, String(used + 1), 600);
  const d = fsGet_('tickets/' + id); if (!d) return { ok: false, error: 'This call does not exist any more.' };
  const tk = d.data, U = usersCache_(), recent = t => t && Date.now() - ts_(t) < 10 * 60000, url = './?open=' + id, ph = tk.phone + (tk.org ? ' · ' + tk.org : '');
  const once = k => { const key = 'n_' + id + '_' + k; if (cache_().get(key)) return false; cache_().put(key, '1', 3600); return true; };
  let to = [], msg = null;
  if (b.event === 'ask' && tk.upd && tk.upd.by === email && recent(tk.upd.at)) {
    to = watchers_(tk, U).filter(e => e !== email);
    fsPatch_('tickets/' + id, { updFor: to });   // the bridge decides who is asked, whatever the app sent
    if (once('ask' + ts_(tk.upd.at))) msg = { title: '🔔 ' + who_(U, email) + ' wants an update', body: ph + (tk.upd.note ? ' — ' + tk.upd.note : ''), tag: id, url };
  } else if (b.event === 'reply' && tk.updAns && tk.updAns.by === email && recent(tk.updAns.at)) {
    to = raisers_(tk).filter(e => e !== email);
    if (once('reply' + ts_(tk.updAns.at))) msg = { title: '💬 Update on ' + tk.phone + ' from ' + who_(U, email), body: tk.updAns.text + (tk.sheetStatus ? ' [' + tk.sheetStatus + ']' : ''), tag: id, url };
  } else if (b.event === 'close' && tk.lastCaller === email && recent(tk.updatedAt) && ['DONE', 'UNREACHABLE', 'CALLBACK'].indexOf(tk.status) > -1) {
    to = raisers_(tk).filter(e => e !== email);
    const last = String(tk.remark || '').split('\n').pop().replace(/^.*?\d{2}:\d{2} [^:]+: /, '').replace(/\s*\[(talk|not answered)[^\]]*\]/g, '');
    const t = tk.status === 'DONE' ? '✅ ' + tk.phone + ' closed by ' + who_(U, email) + (tk.sheetStatus ? ' · ' + tk.sheetStatus : '')
      : tk.status === 'UNREACHABLE' ? '📵 ' + tk.phone + ' not answering (' + (tk.attempts || 0) + ' tries)' : '⏰ ' + tk.phone + ': callback ' + Utilities.formatDate(tk.callbackAt, 'Asia/Kolkata', 'dd MMM HH:mm');
    if (once('close' + ts_(tk.updatedAt))) msg = { title: t, body: last, tag: id, url };
  } else return { ok: false, error: 'Nothing to send.' };
  return { ok: true, sent: msg && to.length ? sendPush_(to, msg) : 0, to: to.length };
}
/** follow-ups and unanswered update requests (office hours only; reads only the calls that are due) */
function followUps_(S, now) {
  let U0 = null; const UU = () => U0 || (U0 = usersCache_());   // the users list is read only if something is due
  const esc = Math.max(10, S.fuEscMin || 120), nag = Math.max(10, S.updNagMin || 120);
  // v7.10: follow-ups are switched off (closed means closed): an old pending follow-up is just cleared, no alerts
  fsQuery_('tickets', [['fuNext', '<=', new Date(now)]]).forEach(d => { const tk = d.data, id = d.path.split('/')[1], url = './?open=' + id; if (!tk.fu || true) return fsPatch_(d.path, { fuNext: null });
    if (!tk.fuStage) {
      sendPush_([tk.fu.by], { title: '📌 Follow-up due: ' + tk.phone, body: (tk.org ? tk.org + ' · ' : '') + (tk.fu.status || tk.sheetStatus || ''), tag: id + 'fu', url });
      fsPatch_(d.path, { fuStage: 1, fuNext: new Date(Math.max(now, ts_(tk.fu.at)) + esc * 60000) });
    } else {
      sendPush_(watchers_(tk, UU()).filter(e => e !== tk.fu.by), { title: '⚠️ Follow-up overdue: ' + who_(UU(), tk.fu.by), body: tk.phone + (tk.org ? ' · ' + tk.org : '') + ' · ' + (tk.fu.status || '') + ' · due ' + Utilities.formatDate(tk.fu.at, 'Asia/Kolkata', 'dd MMM HH:mm'), tag: id + 'fu', url });
      fsPatch_(d.path, { fuStage: 2, fuNext: null });
    } });
  fsQuery_('tickets', [['updNext', '<=', new Date(now)]]).forEach(d => { const tk = d.data, id = d.path.split('/')[1];
    if (tk.upd) sendPush_(managersOf_(tk, UU()).concat(tk.owner || tk.lastCaller || []), { title: '⏳ No reply yet: ' + tk.phone, body: who_(UU(), tk.upd.by) + ' asked for an update ' + Math.round((now - ts_(tk.upd.at)) / 60000) + ' min ago' + (tk.upd.note ? ' — ' + tk.upd.note : ''), tag: id + 'upd', url: './?open=' + id });
    fsPatch_(d.path, { updNext: null }); });
}

// ===================== CALL FILES (photo / video / document from the person who raised the call) =====================
// Firebase Storage is not free any more, so files live in this account's Google Drive, in a private folder (not shared).
// The app sends / asks for files here with the person's sign-in token; this code checks who they are and what they may see.
const FILE_OK_ = /^(image\/(jpeg|png|webp|gif|heic|heif)|video\/(mp4|quicktime|webm|3gpp|x-matroska)|application\/pdf|text\/(plain|csv)|application\/(msword|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet)|vnd\.ms-excel))$/;
function permOf_(u, p, roles) { const o = (u && u.perms) || {}; return Object.prototype.hasOwnProperty.call(o, p) ? !!o[p] : roles.indexOf(u.role) > -1; }
/** same rule as the app: managers / history, the raiser and people who asked too, and the caller once they picked the call */
function canSeeFiles_(u, email, tk) {
  return permOf_(u, 'board', ['manager', 'head', 'admin']) || permOf_(u, 'history', ['manager', 'head', 'admin'])
    || tk.requesterEmail === email || (tk.alsoRequested || []).indexOf(email) > -1
    || (tk.owner === email && tk.status !== 'ASSIGNED') || tk.lastCaller === email || (tk.calls || []).some(k => k.by === email);
}
function filesFolder_() {
  const P = PropertiesService.getScriptProperties(), id = P.getProperty('filesFolder');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { } }
  const f = DriveApp.createFolder(CONFIG.FILES_FOLDER); P.setProperty('filesFolder', f.getId()); return f;
}
function files_(b, email) {
  const u = (fsGet_('users/' + email) || {}).data;
  if (!u || u.active !== true) return { ok: false, error: 'You do not have access to Call Desk.' };
  const id = String(b.ticketId || '');
  if (!/^GC-[0-9]{6}-[0-9]{3,4}$/.test(id)) return { ok: false, error: 'Unknown call.' };
  const rk = 'frate_' + email, used = Number(cache_().get(rk) || 0);
  if (used >= 120) return { ok: false, error: 'Too many files in a short time. Please wait a few minutes.' };
  cache_().put(rk, String(used + 1), 600);
  const d = fsGet_('tickets/' + id); if (!d) return { ok: false, error: 'This call does not exist any more.' };
  const tk = d.data, list = tk.files || [];
  if (b.type === 'file') {
    if (!canSeeFiles_(u, email, tk)) return { ok: false, error: 'You cannot open the files of this call.' };
    const f = list.filter(x => x.id === b.fileId)[0]; if (!f) return { ok: false, error: 'File not found.' };
    const file = DriveApp.getFileById(f.id), fid = filesFolder_().getId();
    let inFolder = false; const it = file.getParents(); while (it.hasNext()) if (it.next().getId() === fid) inFolder = true;
    if (!inFolder || String(file.getDescription() || '').indexOf('Call Desk ' + id + ' ') !== 0) return { ok: false, error: 'File not found.' };   // only files this bridge saved for this call
    const blob = file.getBlob();
    return { ok: true, name: f.name, mime: f.mime, data: Utilities.base64Encode(blob.getBytes()) };
  }
  if (b.type === 'delfiles') {
    if (!permOf_(u, 'deleteData', ['admin'])) return { ok: false, error: 'Only admins can delete call data.' };
    list.forEach(f => { try { const file = DriveApp.getFileById(f.id); if (String(file.getDescription() || '').indexOf('Call Desk ' + id + ' ') === 0) file.setTrashed(true); } catch (e) { } });
    return { ok: true, n: list.length };
  }
  // upload: the raiser, someone who asked too, the caller of the call, or a manager
  const may = tk.requesterEmail === email || (tk.alsoRequested || []).indexOf(email) > -1 || tk.owner === email || permOf_(u, 'board', ['manager', 'head', 'admin']);
  if (!may) return { ok: false, error: 'You cannot add files to this call.' };
  const mime = String(b.mime || ''), name = String(b.name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120);
  if (!FILE_OK_.test(mime)) return { ok: false, error: 'This file type is not allowed. Use a photo, video, PDF, Word, Excel or text file.' };
  const bytes = Utilities.base64Decode(String(b.data || '')), kind = mime.split('/')[0], max = (CONFIG.FILE_MAX_MB[kind] || CONFIG.FILE_MAX_MB.other) * 1048576;
  if (!bytes.length || bytes.length > max) return { ok: false, error: 'File too big (max ' + (CONFIG.FILE_MAX_MB[kind] || CONFIG.FILE_MAX_MB.other) + ' MB).' };
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const cur = (fsGet_('tickets/' + id) || d).data.files || [];
    if (cur.length >= CONFIG.FILES_PER_CALL) return { ok: false, error: 'This call already has ' + CONFIG.FILES_PER_CALL + ' files.' };
    const file = filesFolder_().createFile(Utilities.newBlob(bytes, mime, id + ' · ' + name));
    file.setDescription('Call Desk ' + id + ' · added by ' + email);
    const rec = { id: file.getId(), name, mime, size: bytes.length, by: email, at: new Date() };
    fsPatch_('tickets/' + id, { files: cur.concat(rec) });
    log_('FILE_ADD', id, email, mime, bytes.length);
    return { ok: true, file: { id: rec.id, name, mime, size: rec.size } };
  } finally { lock.releaseLock(); }
}

// ===================== BACKUP MODE (Firebase daily limit used up) =====================
// The app sends new calls here; they go straight into the main tab, callers work them there like before.
// When Firebase is back, untouched rows become normal Call Desk calls again (importBackup_).
// Needs a one-time Deploy → New deployment → Web app (Execute as: Me, Who has access: Anyone).
const isQuota_ = e => /RESOURCE_EXHAUSTED|quota|429/i.test(String(e && (e.message || e)) + ' ' + (e && e.code));
const istDay_ = () => Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyMMdd');
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
/** who sent it: the app's Firebase sign-in token, checked with Google (not with Firestore, which may be down) */
function tokenEmail_(idToken) {
  if (!idToken) return '';
  const ck = 'tok_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken)).slice(0, 40), hit = cache_().get(ck);
  if (hit) return hit;
  const em = tokenEmailNow_(idToken); if (em) cache_().put(ck, em, 600); return em;
}
function tokenEmailNow_(idToken) {
  const r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + CONFIG.FIREBASE_API_KEY,
    { method: 'post', contentType: 'application/json', payload: JSON.stringify({ idToken }), muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) return '';
  const u = (JSON.parse(r.getContentText() || '{}').users || [])[0];
  return u && u.email && u.emailVerified !== false ? low_(u.email) : '';
}
function doPost(e) {
  let b = {}; try { b = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (x) { return out_({ ok: false, error: 'bad request' }); }
  const email = tokenEmail_(b.idToken);
  if (!email) return out_({ ok: false, error: 'Please sign in to Call Desk again.' });
  if (b.type === 'notify') { try { return out_(notify_(b, email)); } catch (x) { log_('NOTIFY', email, x); return out_({ ok: false, error: 'Could not send the notification.' }); } }
  if (b.type === 'upload' || b.type === 'file' || b.type === 'delfiles') { try { return out_(files_(b, email)); } catch (x) { log_('FILES', b.type, email, x); return out_({ ok: false, error: 'Could not handle the file. Please try again.' }); } }
  if (/^bk/.test(String(b.type || ''))) { try { return out_(backup2_(b, email)); } catch (x) { log_('BACKUP2', b.type, email, x); return out_({ ok: false, error: 'The sheet is busy. Please try again.' }); } }
  const users = JSON.parse(PropertiesService.getScriptProperties().getProperty('users') || '{}'), me = users[email];
  if (!me || !me.active) return out_({ ok: false, error: 'You do not have access to Call Desk.' });
  const rk = 'bkrate_' + email, used = Number(cache_().get(rk) || 0);   // at most 30 backup calls per person per 10 min
  if (used >= 30) return out_({ ok: false, error: 'Too many calls in a short time. Please wait a few minutes.' });
  cache_().put(rk, String(used + 1), 600);
  const phone = digits10_(b.phone);
  if (phone.length !== 10) return out_({ ok: false, error: 'Please enter a 10-digit number.' });
  const lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    const m = main_(), n = m.sh.getLastRow(), c = CONFIG;
    // same number already open in the sheet (manual, backup or Call Desk row)? don't add it twice
    if (n >= 2) {
      const start = Math.max(2, n - 1500), cnt = n - start + 1, openLike = c.OPEN_LIKE.map(low_), since = Date.now() - c.MANUAL_DUP_DAYS * 86400000;
      const lo = Math.min(m.col.date, m.col.phone, m.col.status, m.col.working), hi = Math.max(m.col.date, m.col.phone, m.col.status, m.col.working);
      const V = m.sh.getRange(start, lo, cnt, hi - lo + 1).getValues();
      for (let i = V.length - 1; i >= 0; i--) {
        const r = V[i], d = r[m.col.date - lo];
        if (digits10_(r[m.col.phone - lo]) === phone && openLike.indexOf(low_(r[m.col.status - lo])) > -1 && !(ts_(d) && ts_(d) < since))
          return out_({ ok: true, duplicate: true, row: start + i, working: String(r[m.col.working - lo] || '') });
      }
    }
    const row = lastDataRow_(m) + 1;
    if (row > m.sh.getMaxRows()) m.sh.insertRowsAfter(m.sh.getMaxRows(), 50);
    if (row > 2) {
      const src = m.sh.getRange(row - 1, 1, 1, m.lastCol), dst = m.sh.getRange(row, 1, 1, m.lastCol);
      src.copyTo(dst, SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
      src.copyTo(dst, SpreadsheetApp.CopyPasteType.PASTE_DATA_VALIDATION, false);
    }
    const d = new Date(); d.setHours(0, 0, 0, 0);
    const notes = String(b.notes || '').slice(0, 2000), pri = b.priority === 'High' ? 'High' : 'Normal';
    writeCells_(m, row, { date: d, person: me.name || email.split('@')[0], source: String(b.source || ''), issue: (pri === 'High' ? '[High] ' : '') + notes,
      phone: phone, org: String(b.org || '').slice(0, 200), working: '', concern: '', status: c.ST_OPEN, remark: '[Backup] raised while Call Desk was down' });
    const id = 'BK-' + istDay_() + '-' + Utilities.getUuid().slice(0, 6);
    m.sh.getRange(row + ':' + row).addDeveloperMetadata('cd_backup', JSON.stringify({ id, email, pri, at: Date.now() }));
    PropertiesService.getScriptProperties().setProperty('backupPending', '1'); cache_().remove('bkq');
    log_('BACKUP_RAISE', id, email, phone);
    return out_({ ok: true, id, row });
  } finally { lock.releaseLock(); }
}
/** Firebase is back: each untouched backup row becomes a normal call (and stays linked to its row); rows someone already worked stay as they are. */
function importBackup_() {
  const P = PropertiesService.getScriptProperties();
  if (P.getProperty('backupPending') !== '1') return 0;
  const m = main_(), mds = m.sh.createDeveloperMetadataFinder().withKey('cd_backup').find();
  let n = 0;
  mds.forEach(md => {
    const row = md.getLocation().getRow().getRow(), info = JSON.parse(md.getValue() || '{}');
    const lo = 1, V = m.sh.getRange(row, lo, 1, m.lastCol).getValues()[0], val = k => V[m.col[k] - lo];
    const untouched = low_(val('status')) === low_(CONFIG.ST_OPEN) && !String(val('working')).trim();
    if (untouched) {
      const phone = digits10_(val('phone'));
      const op = fsGet_('openPhones/' + phone), opT = op ? fsGet_('tickets/' + op.data.ticketId) : null;
      if (opT && OPEN.indexOf(opT.data.status) > -1) {   // raised in Call Desk too meanwhile: keep the Call Desk one
        writeCells_(m, row, { remark: String(val('remark') || '') + ' · same number already open as ' + opT.data.id });
      } else {
        const now = new Date(), id = 'GC-' + istDay_() + '-B' + info.id.slice(-6), u = (JSON.parse(P.getProperty('users') || '{}')[info.email]) || {};
        const notes = String(val('issue') || '').replace(/^\[High\] /, '');
        fsCommit_([
          { update: { name: 'projects/' + CONFIG.FIREBASE_PROJECT_ID + '/databases/(default)/documents/tickets/' + id, fields: fields_({ id, createdAt: new Date(info.at || now), requesterEmail: info.email || '', requesterName: u.name || String(val('person') || ''),
            source: String(val('source') || ''), phone, org: String(val('org') || ''), orgLower: low_(val('org')), priority: info.pri || 'Normal', notes: notes + '\n[Raised in backup mode]',
            recallReason: '', afterHours: '', status: 'NEW', sheetStatus: '', concern: '', owner: '', activeOwner: '', prefOwner: '', assignedAt: null, startedAt: null, firstCallAt: null,
            callbackAt: null, alertDue: null, slaDue: new Date(now.getTime() + 30 * 60000), attempts: 0, reschedules: 0, outcome: '', remark: '', closedAt: null, alsoRequested: [], repeatOf: '',
            alertedAt: null, held: false, picked: false, updatedAt: now, synced: true, backup: true }) }, currentDocument: { exists: false } },
          { update: { name: 'projects/' + CONFIG.FIREBASE_PROJECT_ID + '/databases/(default)/documents/openPhones/' + phone, fields: fields_({ ticketId: id, createdAt: now }) } }
        ]);
        m.sh.getRange(row + ':' + row).addDeveloperMetadata('cd_ticket', id);
        n++;
      }
    }
    md.remove();
  });
  P.setProperty('backupPending', '0');
  if (mds.length) log_('BACKUP_IMPORT', mds.length + ' rows, ' + n + ' back in Call Desk');
  return n;
}

// ===================== BACKUP MODE 2.0 (v7.11): the app keeps working from the sheet =====================
// Only used while Firebase's free daily limit is used up. Reads/writes go to the main tab; every action is also written to a
// hidden "CD backup log" tab, and when Firebase is back replayBackup_() brings Call Desk up to date (nothing rings twice).
const BK_LOG = 'CD backup log';
const BK_HEAD = ['At', 'Type', 'Email', 'Row', 'Ticket', 'Phone', 'Status', 'Concern', 'Remark', 'Applied'];
function bkLog_() {
  const ss = ss_(); let sh = ss.getSheetByName(BK_LOG);
  if (!sh) { sh = ss.insertSheet(BK_LOG); sh.getRange(1, 1, 1, BK_HEAD.length).setValues([BK_HEAD]).setFontWeight('bold'); sh.setFrozenRows(1); try { sh.hideSheet(); } catch (e) { } }
  return sh;
}
function bkAddLog_(o) {
  bkLog_().appendRow([new Date(), o.type, o.email, o.row || '', o.tid || '', o.phone || '', o.status || '', o.concern || '', String(o.remark || '').slice(0, 1000), '']);
  PropertiesService.getScriptProperties().setProperty('bkOps', '1');
}
const BK_ROLE_ = { u: 'user', c: 'caller', m: 'manager', h: 'head', a: 'admin' };
function bkMe_(email) {
  const users = JSON.parse(PropertiesService.getScriptProperties().getProperty('users') || '{}'), u = users[email];
  if (!u || !u.active) return null;
  return { email, name: u.name || email.split('@')[0], role: BK_ROLE_[u.r] || u.role || 'user' };
}
const bkWorker_ = me => ['caller', 'manager', 'head', 'admin'].indexOf(me.role) > -1;
/** the open part of the sheet: last 1500 rows, only rows whose status is still open-like (cached 15 s, so 20 apps polling cost almost nothing) */
function bkRows_(fresh) {
  const hit = !fresh && cache_().get('bkq');
  if (hit) return JSON.parse(hit);
  const m = main_(), n = m.sh.getLastRow(), out = [];
  if (n >= 2) {
    const start = Math.max(2, n - 1500), cnt = n - start + 1, V = m.sh.getRange(start, 1, cnt, m.lastCol).getValues(), openLike = CONFIG.OPEN_LIKE.map(low_);
    for (let i = 0; i < V.length; i++) {
      const r = V[i], v = k => r[m.col[k] - 1], st = String(v('status') || '').trim(), ph = digits10_(v('phone'));
      if (!ph || openLike.indexOf(low_(st)) < 0) continue;
      const d = v('date'); out.push({ row: start + i, date: d instanceof Date ? d.getTime() : String(d || ''), person: String(v('person') || ''), source: String(v('source') || ''), issue: String(v('issue') || '').slice(0, 400),
        phone: ph, org: String(v('org') || ''), working: String(v('working') || '').trim(), concern: String(v('concern') || ''), status: st, remark: String(v('remark') || '').slice(-300) });
    }
  }
  try { cache_().put('bkq', JSON.stringify(out), 15); } catch (e) { }
  return out;
}
/** the row of this phone (rows can move if someone inserts a row): the given row if it still holds that number, else search the open rows */
function bkFindRow_(m, row, phone) {
  if (row >= 2 && digits10_(m.sh.getRange(row, m.col.phone).getValue()) === phone) return row;
  const r = bkRows_(true).filter(x => x.phone === phone).pop(); return r ? r.row : 0;
}
function bkTid_(m, row) {
  try { const f = m.sh.getRange(row + ':' + row).createDeveloperMetadataFinder().withKey('cd_ticket').find(); return f.length ? f[0].getValue() : ''; } catch (e) { return ''; }
}
function backup2_(b, email) {
  const me = bkMe_(email);
  if (!me) return { ok: false, error: 'You do not have access to Call Desk.' };
  if (b.type === 'bkme') return { ok: true, me, lists: lists_(), sheet: CONFIG.SPREADSHEET_ID ? 'https://docs.google.com/spreadsheets/d/' + CONFIG.SPREADSHEET_ID + '/edit' : '' };
  if (b.type === 'bkq') {
    if (!bkWorker_(me)) return { ok: false, error: 'Only callers and managers see the queue.' };
    return { ok: true, me, rows: bkRows_(false), at: Date.now() };
  }
  if (b.type === 'bkmine') {   // my raised calls, last 30 days, from the sheet
    const m = main_(), n = m.sh.getLastRow(), out = [], since = Date.now() - 30 * 86400000, nm = low_(me.name);
    if (n >= 2) { const start = Math.max(2, n - 3000), V = m.sh.getRange(start, 1, n - start + 1, m.lastCol).getValues();
      V.forEach((r, i) => { const v = k => r[m.col[k] - 1], d = v('date'); if (low_(v('person')) !== nm || (d instanceof Date && d.getTime() < since)) return;
        out.push({ row: start + i, date: d instanceof Date ? d.getTime() : '', source: String(v('source') || ''), issue: String(v('issue') || '').slice(0, 300), phone: digits10_(v('phone')), org: String(v('org') || ''), working: String(v('working') || ''), status: String(v('status') || ''), concern: String(v('concern') || ''), remark: String(v('remark') || '').slice(-300) }); }); }
    return { ok: true, rows: out.reverse().slice(0, 200) };
  }
  if (b.type === 'bksearch') {   // History / Search while Firebase is down
    const m = main_(), n = m.sh.getLastRow(), q = String(b.q || '').trim().toLowerCase(), qd = q.replace(/\D/g, ''), days = Math.min(60, Number(b.days) || 7), since = Date.now() - days * 86400000, out = [];
    if (n >= 2) { const start = Math.max(2, n - 4000), V = m.sh.getRange(start, 1, n - start + 1, m.lastCol).getValues();
      for (let i = V.length - 1; i >= 0 && out.length < 300; i--) { const r = V[i], v = k => r[m.col[k] - 1], d = v('date'), ph = digits10_(v('phone'));
        if (q) { if (!(qd.length >= 5 ? ph.indexOf(qd.slice(-10)) > -1 : low_(v('org')).indexOf(q) > -1)) continue; }
        else if (!(d instanceof Date) || d.getTime() < since) continue;
        out.push({ row: start + i, date: d instanceof Date ? d.getTime() : '', person: String(v('person') || ''), source: String(v('source') || ''), issue: String(v('issue') || '').slice(0, 300), phone: ph, org: String(v('org') || ''), working: String(v('working') || ''), status: String(v('status') || ''), concern: String(v('concern') || ''), remark: String(v('remark') || '').slice(-300) }); } }
    return { ok: true, rows: out };
  }
  if (['bktake', 'bkdone', 'bkna', 'bkback'].indexOf(b.type) > -1) {
    if (!bkWorker_(me)) return { ok: false, error: 'Only callers and managers can work calls.' };
    const phone = digits10_(b.phone); if (phone.length !== 10) return { ok: false, error: 'Bad number.' };
    const lock = LockService.getScriptLock(); lock.waitLock(15000);
    try {
      const m = main_(), row = bkFindRow_(m, Number(b.row) || 0, phone);
      if (!row) return { ok: false, error: 'This call is no longer open in the sheet.' };
      const cur = m.sh.getRange(row, 1, 1, m.lastCol).getValues()[0], v = k => cur[m.col[k] - 1], working = String(v('working') || '').trim(), st = String(v('status') || '');
      const mine = !working || low_(working) === low_(me.name), boss = ['manager', 'head', 'admin'].indexOf(me.role) > -1;
      if (CONFIG.OPEN_LIKE.map(low_).indexOf(low_(st)) < 0) return { ok: false, error: 'Already closed in the sheet (' + st + ').' };
      const tid = bkTid_(m, row), stamp = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd MMM HH:mm');
      if (b.type === 'bktake') {
        if (working && !mine && low_(st) !== low_(CONFIG.ST_NOT_ANSWERING)) return { ok: false, error: working + ' already has this call.' };
        writeCells_(m, row, { working: me.name });
        bkAddLog_({ type: 'take', email, row, tid, phone });
      } else if (b.type === 'bkback') {
        if (!mine && !boss) return { ok: false, error: working + ' has this call.' };
        writeCells_(m, row, { working: '', remark: (String(v('remark') || '') + '\n[' + stamp + '] ' + me.name + ': back to queue' + (b.remark ? ' (' + String(b.remark).slice(0, 200) + ')' : '')).trim() });
        bkAddLog_({ type: 'back', email, row, tid, phone, remark: b.remark });
      } else {
        if (!mine && !boss) return { ok: false, error: working + ' has this call.' };
        const remark = String(b.remark || '').trim().slice(0, 1000);
        if (b.type === 'bkdone' && !remark) return { ok: false, error: 'Please write the remark.' };
        const status = b.type === 'bkna' ? CONFIG.ST_NOT_ANSWERING : String(b.status || CONFIG.ST_DONE_DEFAULT);
        const set = { working: me.name, status, remark: (String(v('remark') || '').replace(/^\[Backup\] raised while Call Desk was down$/, '') + '\n[' + stamp + '] ' + me.name + ': ' + (b.type === 'bkna' ? 'not answering' : '') + (remark ? (b.type === 'bkna' ? ' · ' : '') + remark : '')).trim() };
        if (b.concern) set.concern = String(b.concern);
        writeCells_(m, row, set);
        bkAddLog_({ type: b.type === 'bkna' ? 'na' : 'done', email, row, tid, phone, status, concern: b.concern || '', remark });
      }
      cache_().remove('bkq');
      return { ok: true, row, rows: bkRows_(true) };
    } finally { lock.releaseLock(); }
  }
  return { ok: false, error: 'Unknown request.' };
}
/** Firebase is back: apply what callers did in backup mode, so Call Desk matches the sheet (final state per call only). */
function replayBackup_() {
  const P = PropertiesService.getScriptProperties();
  if (P.getProperty('bkOps') !== '1') return 0;
  const sh = bkLog_(), n = sh.getLastRow(); if (n < 2) { P.setProperty('bkOps', '0'); return 0; }
  const V = sh.getRange(2, 1, n - 1, BK_HEAD.length).getValues(), last = {}, rowsOf = {};
  V.forEach((r, i) => { if (r[9] || !r[4]) { if (!r[9] && !r[4]) sh.getRange(i + 2, 10).setValue('sheet only'); return; } last[r[4]] = { at: r[0], type: r[1], email: low_(r[2]), phone: String(r[5]), status: r[6], concern: r[7], remark: r[8] }; (rowsOf[r[4]] = rowsOf[r[4]] || []).push(i + 2); });
  const adj = (e, d) => { if (!e) return; const u = fsGet_('users/' + e); if (u) fsPatch_('users/' + e, { activeCount: Math.max(0, (u.data.activeCount || 0) + d) }); };
  let done = 0;
  Object.keys(last).forEach(tid => {
    const op = last[tid], t = fsGet_('tickets/' + tid); let note = 'skip';
    try {
      if (t && OPEN.indexOf(t.data.status) > -1) {
        const was = t.data, wasActive = ['ASSIGNED', 'IN_CALL'].indexOf(was.status) > -1 ? was.owner : '', at = op.at instanceof Date ? op.at : new Date(), now = new Date();
        if (op.type === 'take') {
          fsPatch_('tickets/' + tid, { status: 'IN_CALL', owner: op.email, activeOwner: op.email, lastCaller: op.email, assignedAt: at, startedAt: at, firstCallAt: was.firstCallAt || at, held: false, synced: true, updatedAt: now });
          if (wasActive !== op.email) { adj(wasActive, -1); adj(op.email, 1); } note = 'in call';
        } else if (op.type === 'back') {
          fsPatch_('tickets/' + tid, { status: 'NEW', owner: '', activeOwner: '', synced: true, updatedAt: now }); adj(wasActive, -1); note = 'queue';
        } else if (op.type === 'na') {
          fsPatch_('tickets/' + tid, { status: 'CALLBACK', outcome: 'NOT_REACHABLE', callbackAt: new Date(now.getTime() + 30 * 60000), attempts: (was.attempts || 0) + 1, owner: '', activeOwner: '', prefOwner: '', lastCaller: op.email,
            remark: (String(was.remark || '') + '\n[backup] ' + op.email.split('@')[0] + ': not answering' + (op.remark ? ' · ' + op.remark : '')).trim(), synced: true, updatedAt: now });
          adj(wasActive, -1); note = 'not answering';
        } else if (op.type === 'done') {
          fsPatch_('tickets/' + tid, { status: 'DONE', outcome: 'DONE', sheetStatus: op.status || CONFIG.ST_DONE_DEFAULT, concern: op.concern || was.concern || '', remark: (String(was.remark || '') + '\n[backup] ' + op.remark).trim(),
            closedAt: at, owner: op.email, activeOwner: '', lastCaller: op.email, firstCallAt: was.firstCallAt || at, synced: true, updatedAt: now });
          adj(wasActive, -1);
          const opn = fsGet_('openPhones/' + op.phone); if (opn && opn.data.ticketId === tid) fsCommit_([{ delete: 'projects/' + CONFIG.FIREBASE_PROJECT_ID + '/databases/(default)/documents/openPhones/' + op.phone }]);
          note = 'closed';
        }
        done++;
      } else note = t ? 'already ' + t.data.status : 'not found';
    } catch (e) { if (isQuota_(e)) throw e; note = 'error: ' + String(e).slice(0, 80); }
    rowsOf[tid].forEach(r => sh.getRange(r, 10).setValue(note));
  });
  P.setProperty('bkOps', '0');
  log_('BACKUP_REPLAY', done + ' calls updated');
  return done;
}
