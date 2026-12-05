// Relays messages between the Call Desk app page and the extension. Does nothing on other netlify.app sites.
if (document.querySelector('meta[name="calldesk-app"]')) {
  const ver = chrome.runtime.getManifest().version;
  window.addEventListener('message', e => {
    if (e.source !== window || !e.data || e.data.cdxTo !== 'ext') return;
    try { chrome.runtime.sendMessage({ from: 'app', data: e.data }).catch(() => { }); } catch (err) { }
  });
  chrome.runtime.onMessage.addListener(m => { if (m && m.cdxTo === 'app') window.postMessage(Object.assign({}, m.data, { cdxFrom: 'ext' }), location.origin); });
  window.postMessage({ cdxFrom: 'ext', type: 'installed', version: ver }, location.origin);
}
