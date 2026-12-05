if (!window.__cdxBridge) { window.__cdxBridge = true;
// Relays messages between the portal page and the extension (content scripts in the page's own world can't use chrome.runtime).
chrome.runtime.onMessage.addListener(m => { if (m && m.cdxTo === 'portal') window.postMessage(m, location.origin); });
window.addEventListener('message', e => {
  if (e.source !== window || !e.data || e.data.cdxFrom !== 'portal') return;
  try { chrome.runtime.sendMessage({ from: 'portal', data: e.data }).catch(() => { }); } catch (err) { }
});
}
