// Call Desk service worker: makes the app installable and opens it fast.
// The page is fetched fresh (network first). If the network is slow or drops the connection (some office firewalls do),
// the last good copy opens from this computer after 4 s, and Firebase keeps working live inside it.
const CACHE = 'calldesk-v6.50';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'sakuga-core.js'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
const fromCache = req => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('index.html'));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;      // Firebase / Google calls are never cached
  if (u.search) return;                                                        // version checks (?v=...) always go to the network, never stored
  const net = fetch(e.request).then(r => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); } return r; });
  if (e.request.mode === 'navigate') {                                         // opening the app: give the network 4 s, then the saved copy
    e.respondWith(new Promise(ok => { let done = false; const t = setTimeout(() => fromCache(e.request).then(r => { if (r && !done) { done = true; ok(r); } }), 4000);
      net.then(r => { if (!done) { done = true; clearTimeout(t); ok(r); } }, () => fromCache(e.request).then(r => { if (!done) { done = true; clearTimeout(t); ok(r || Response.error()); } })); }));
    return;
  }
  e.respondWith(net.catch(() => fromCache(e.request)));
});

// ---------- push notifications (sent by the Call Desk bridge through Firebase Cloud Messaging) ----------
self.addEventListener('push', e => {
  let d = {}; try { const j = e.data ? e.data.json() : {}; d = j.data || j.notification || j; } catch (x) { }
  const title = d.title || 'Call Desk', url = d.url || './';
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    const open = cs.find(c => c.visibilityState === 'visible' && c.focused);
    if (open) { open.postMessage({ type: 'push', title, body: d.body || '' }); return; }     // Call Desk is on screen: it shows the update itself
    return self.registration.showNotification(title, { body: d.body || '', tag: d.tag || 'calldesk', renotify: true, icon: 'icon-192.png', badge: 'icon-192.png', data: { url } });
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    const c = cs.find(x => x.url.startsWith(self.registration.scope));
    if (c) { c.postMessage({ type: 'open', url }); return c.focus(); }
    return clients.openWindow(url);
  }));
});
