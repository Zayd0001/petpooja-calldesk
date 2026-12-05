// Runs inside the **** portal page (same as the portal's own code), so it uses the agent's own login.
// 1) dial: sends the same request as the portal's "Call" button (p/make-call)
// 2) listens to the portal's live call events (util.updateData) → talk time, answered or not, recording link
(() => {
  if (window.__callDeskConnector) return; window.__callDeskConnector = true;
  const calls = {};                       // xnid → what we know about that call
  let pending = null;                     // the call Call Desk asked us to dial {phone, ticketId, at}
  let hooked = false;
  // the portal declares util / loginid as page globals; they may be `let/const` (not on window), so read them by name
  const U = () => { try { return util; } catch (e) { return window.util; } };            // eslint-disable-line no-undef
  const hasLogin = () => { try { return typeof loginid !== 'undefined'; } catch (e) { return 'loginid' in window; } };   // eslint-disable-line no-undef
  const loginVal = () => { try { return loginid; } catch (e) { return window.loginid; } };   // eslint-disable-line no-undef
  const last10 = s => String(s || '').replace(/\D/g, '').slice(-10);
  const post = m => window.postMessage(Object.assign({ cdxFrom: 'portal' }, m), location.origin);

  function hook() {
    const u = U();
    if (!u || typeof u.updateData !== 'function') return;
    if (u.updateData.__cdx) { hooked = true; return; }
    const orig = u.updateData;
    const wrapped = function (obj) { try { onData(obj); } catch (e) { console.warn('[Call Desk]', e); } return orig.apply(this, arguments); };
    wrapped.__cdx = true; u.updateData = wrapped; hooked = true;
  }
  hook(); setInterval(hook, 1000);         // the portal can rebuild util after login

  const rec = x => calls[x] || (calls[x] = { xnid: x, phone: '', seenAt: Date.now(), talkAt: 0, endAt: 0, arc: null, sent: false });
  function onData(obj) {
    if (!obj || typeof obj !== 'object') return;
    if (obj.indicator === 'cd') {
      Object.keys(obj).forEach(k => {
        const c = obj[k]; if (k === 'indicator' || !c || !c.xnid) return;
        const r = rec(c.xnid); r.phone = last10(c.customerNumber) || r.phone; r.state = c.state; r.lastAt = Date.now();
        if (c.state === 'RING' && c.indicator === 'AGENT_RING') maybeAnswer(r);
        if (c.indicator === 'TALKING' && !r.talkAt) r.talkAt = Number(c.upTime) || Date.now();   // upTime is only fresh on TALKING
        if (c.state === 'HUNGUP' && !r.endAt) {
          const t = Number(c.time); r.endAt = t && t >= r.talkAt && t > Date.now() - 600000 ? t : Date.now();
          setTimeout(() => finish(r), 8000);                   // the summary (arc) usually comes ~1 s later; don't wait forever
        }
        post({ type: 'state', xnid: c.xnid, phone: r.phone, state: c.state, sub: c.indicator || '' });
      });
    } else if (obj.indicator === 'arc') {
      Object.keys(obj).forEach(k => {
        const a = obj[k]; if (k === 'indicator' || !a || !a.xnid) return;
        const r = rec(a.xnid); r.arc = a; r.phone = r.phone || last10(a.customerNumber);
        if (r.endAt) finish(r);
      });
    }
  }
  function finish(r) {
    if (r.sent) return; r.sent = true;
    const a = r.arc || {}, talkSec = r.talkAt && r.endAt ? Math.max(0, Math.round((r.endAt - r.talkAt) / 1000)) : 0;
    const answered = a.disposition ? a.disposition === 'ANSWER' : !!r.talkAt;
    const mine = pending && pending.phone === r.phone && Date.now() - pending.at < 3 * 3600000;
    post({ type: 'ended', call: { xnid: r.xnid, phone: r.phone, answered, talkSec: answered ? talkSec : 0, totalSec: Number(a.duration) || null,
      disposition: a.disposition || (answered ? 'ANSWER' : 'NOANSWER'), recording: a.recording || '', receivedBy: a.receivedBy || '', at: r.endAt || Date.now(),
      ticketId: mine ? pending.ticketId : '' } });
  }
  // the portal rings the agent's softphone first; for a call Call Desk just dialled, answer it for the agent
  function maybeAnswer(r) {
    if (!pending || !pending.autoAnswer || pending.phone !== r.phone || Date.now() - pending.at > 60000) return;
    let n = 0; const t = setInterval(() => {
      const b = document.getElementById('webrtcAnswerButton');
      if (b && b.offsetParent !== null) { b.click(); clearInterval(t); } else if (++n > 20) clearInterval(t);
    }, 300);
  }
  // is the agent still logged in to the portal? (checked at most once a minute)
  let sess = { at: 0, ok: null };
  async function session() {
    if (Date.now() - sess.at < 60000) return sess.ok;
    try { const r = await fetch('p/username', { credentials: 'include' }); const t = await r.text();
      sess = { at: Date.now(), ok: r.ok && !/No active session/i.test(t) && r.status !== 401 }; }
    catch (e) { sess = { at: Date.now(), ok: null }; }
    return sess.ok;
  }
  const liveOnScreen = () => { const el = document.getElementById('callIndicatorUP'); return !!(el && el.offsetParent !== null && /live call/i.test(el.textContent || '')); };
  const busy = () => liveOnScreen() || Object.values(calls).some(r => !r.endAt && (r.state === 'UP') && Date.now() - (r.lastAt || r.seenAt) < 10 * 60000);
  let lastBusyAt = 0;

  window.addEventListener('message', async e => {
    const d = e.data; if (e.source !== window || !d || d.cdxTo !== 'portal') return;
    if (d.type === 'ping') return post({ type: 'portal-status', ready: hooked && hasLogin(), busy: busy(), loggedIn: await session() });
    if (d.type !== 'dial') return;
    const phone = last10(d.phone), reply = (ok, error) => post({ type: 'dial-result', reqId: d.reqId, ticketId: d.ticketId, phone, ok, error: error || '' });
    if (!/^\d{10}$/.test(phone)) return reply(false, 'bad-number');
    if (!hooked) hook();
    if (!hooked) return reply(false, 'portal-not-ready: call events not found (util=' + !!U() + ')');
    if (busy() && Date.now() - lastBusyAt > 30000) { lastBusyAt = Date.now(); return reply(false, 'busy'); }   // pressing Dial again within 30 s dials anyway
    pending = { phone, ticketId: d.ticketId, at: Date.now(), autoAnswer: d.autoAnswer !== false };
    try {   // exactly what the portal's Call button sends
      const r = await fetch('p/make-call?number=' + encodeURIComponent(phone) + '&loginId=' + encodeURIComponent(loginVal()), { credentials: 'include' });
      const txt = await r.text();
      if (r.status === 401 || r.status === 403 || /No active session/i.test(txt)) return reply(false, 'logged-out');
      if (!r.ok) return reply(false, 'portal-error: ' + (txt || r.status).toString().slice(0, 120));
      reply(true);
    } catch (err) { reply(false, 'network'); }
  });
  // activity in the portal tab counts as "at the desk" for Call Desk's auto-call (sent at most every 20 s)
  let actAt = 0; ['mousemove', 'keydown', 'pointerdown', 'scroll'].forEach(e => addEventListener(e, () => { if (Date.now() - actAt > 20000) { actAt = Date.now(); post({ type: 'activity' }); } }, { passive: true, capture: true }));
  post({ type: 'portal-status', ready: hooked && hasLogin(), busy: false });
})();
