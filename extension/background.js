// Routes messages: Call Desk app tab(s) ⇄ **** portal tab.
// Only the Call Desk site itself may talk to the connector (it can dial and it sees live calls).
const APP_ORIGINS = chrome.runtime.getManifest().content_scripts.flatMap(c => c.js.includes('app-bridge.js') ? c.matches : []).map(u => u.replace(/\/\*$/, ''));
const appOk = u => { try { return APP_ORIGINS.includes(new URL(u).origin); } catch (e) { return false; } };
const PORTAL = 'https://****/portal/';
const getApps = async () => (await chrome.storage.session.get('apps')).apps || [];
async function addApp(id) { const a = await getApps(); if (!a.includes(id)) { a.push(id); await chrome.storage.session.set({ apps: a }); } }
async function dropApp(id) { await chrome.storage.session.set({ apps: (await getApps()).filter(x => x !== id) }); }
async function portalTab() { return (await chrome.tabs.query({ url: PORTAL + '*' }))[0] || null; }
function toApp(id, data) { chrome.tabs.sendMessage(id, { cdxTo: 'app', data: Object.assign({}, data, { cdxFrom: undefined, cdxTo: undefined }) }).catch(() => dropApp(id)); }
// send to the portal tab; if the tab was opened before the extension was installed/updated, inject the scripts first (no F5 needed)
async function toPortal(tab, data) {
  const msg = Object.assign({}, data, { cdxTo: 'portal', cdxFrom: undefined });
  try { return await chrome.tabs.sendMessage(tab.id, msg); }
  catch (e) {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['portal-main.js'], world: 'MAIN' });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['portal-bridge.js'] });
    await new Promise(r => setTimeout(r, 300));
    return chrome.tabs.sendMessage(tab.id, msg);
  }
}

chrome.runtime.onMessage.addListener((m, sender) => {
  (async () => {
    if (m.from === 'app' && sender.tab && appOk(sender.url || sender.tab.url)) {
      const app = sender.tab.id, d = m.data; await addApp(app);
      if (d.type === 'hello') {
        chrome.tabs.update(app, { autoDiscardable: false }).catch(() => { });   // Memory Saver must never put Call Desk to sleep
        const p = await portalTab();
        toApp(app, { type: 'status', portal: !!p, version: chrome.runtime.getManifest().version });
        sendPc([app]);
        if (p) toPortal(p, { type: 'ping' }).catch(() => toApp(app, { type: 'portal-status', ready: false, error: 'refresh' }));
      } else if (d.type === 'dial') {
        const p = await portalTab();
        if (!p) { await chrome.tabs.create({ url: PORTAL, active: true }); return toApp(app, { type: 'dial-result', reqId: d.reqId, ticketId: d.ticketId, ok: false, error: 'portal-closed' }); }
        toPortal(p, d).catch(() => toApp(app, { type: 'dial-result', reqId: d.reqId, ticketId: d.ticketId, ok: false, error: 'portal-not-ready' }));
      } else if (d.type === 'guard') {
        await chrome.storage.local.set({ guard: { on: !!d.on, url: d.url || '', office: d.office || null, at: Date.now() } });
      } else if (d.type === 'pc?') {
        sendPc([app]);
      } else if (d.type === 'ring') {
        await ring(app, !!d.on, d);
      } else if (d.type === 'open-portal') {
        const p = await portalTab();
        if (p) { chrome.tabs.update(p.id, { active: true }); chrome.windows.update(p.windowId, { focused: true }); } else chrome.tabs.create({ url: PORTAL });
      }
    } else if (m.from === 'portal') {
      for (const id of await getApps()) toApp(id, m.data);
    }
  })();
});
chrome.tabs.onRemoved.addListener(async id => {
  if ((await getApps()).includes(id)) { await ring(id, false); return dropApp(id); }
  if (!(await portalTab())) for (const a of await getApps()) toApp(a, { type: 'status', portal: false });
});

// ---------- ring through an offscreen page (plays even if the Call Desk tab was never clicked) ----------
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  try { await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['AUDIO_PLAYBACK'], justification: 'Ring for new Call Desk calls' }); }
  catch (e) { if (!String(e).includes('single offscreen')) throw e; }
}
async function ring(app, on, d) {
  if (on) await chrome.storage.local.set({ snd: { tone: (d && d.tone) || 'classic', vol: (d && d.vol) || 100, data: (d && d.tone === 'custom' && typeof d.data === 'string' && d.data.length < 600000) ? d.data : '' } });
  const r = (await chrome.storage.session.get('ringers')).ringers || [];
  const next = on ? (r.includes(app) ? r : r.concat(app)) : r.filter(x => x !== app);
  await chrome.storage.session.set({ ringers: next });
  if (next.length) { await ensureOffscreen(); const snd = (await chrome.storage.local.get('snd')).snd || {}; const res = await chrome.runtime.sendMessage({ target: 'offscreen', ring: true, tone: snd.tone, vol: snd.vol, data: snd.data || undefined }).catch(e => ({ ok: false, error: String(e) })); await chrome.storage.session.set({ lastRing: res }); }
  else if (await chrome.offscreen.hasDocument()) { await chrome.runtime.sendMessage({ target: 'offscreen', ring: false }).catch(() => { }); await chrome.storage.session.set({ lastRing: { stopped: true } }); }
}
// ---------- PC activity for the whole computer (not only this tab): active / idle / locked ----------
chrome.idle.setDetectionInterval(60);
async function sendPc(apps, state) {
  state = state || await chrome.idle.queryState(60);
  for (const id of apps || await getApps()) toApp(id, { type: 'pc', state });
}
chrome.idle.onStateChanged.addListener(state => sendPc(null, state));

// ---------- guard: callers keep Call Desk open during office hours ----------
// If the Call Desk tab/app was closed while Chrome is running, it is opened again (pinned, in the background).
// Signing out of Call Desk turns this off; signing in turns it on again.
function inOffice(o) {
  if (!o) return false;
  const ist = new Date(Date.now() + 330 * 60000), day = ist.getUTCDay(), m = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const hm = s => { const a = String(s || '0:0').split(':').map(Number); return a[0] * 60 + (a[1] || 0); };
  return (o.days || []).includes(day) && m >= hm(o.start) && m < hm(o.end);
}
async function guard() {
  const g = (await chrome.storage.local.get('guard')).guard;
  if (!g || !g.on || !/^https:\/\//.test(g.url || '')) return 'off';
  if (!inOffice(g.office)) return 'closed';
  const open = await chrome.tabs.query({ url: g.url + '*' });
  if (open.length) {   // a tab Chrome put to sleep (Memory Saver) cannot ring: wake it
    for (const t of open) { if (t.discarded) await chrome.tabs.reload(t.id).catch(() => { }); if (t.autoDiscardable) chrome.tabs.update(t.id, { autoDiscardable: false }).catch(() => { }); }
    return 'open';
  }
  const normal = (await chrome.windows.getAll({ windowTypes: ['normal'] }))[0];
  let t;
  if (normal) t = await chrome.tabs.create({ windowId: normal.id, url: g.url, active: false, pinned: true });
  else t = ((await chrome.windows.create({ url: g.url, focused: false, state: 'minimized' })).tabs || [])[0];
  if (t) chrome.tabs.update(t.id, { autoDiscardable: false }).catch(() => { });
  return 'reopened';
}
chrome.alarms.create('guard', { periodInMinutes: 0.5 });   // every 30 sec (the shortest Chrome allows)
chrome.runtime.onInstalled.addListener(() => guard().catch(() => { }));
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'guard') guard().catch(() => { }); });
chrome.runtime.onStartup.addListener(() => guard().catch(() => { }));
