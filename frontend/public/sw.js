// MyAppsUptime service worker: offline app shell and push notifications. /api/* is never cached.
const CACHE = 'mau-shell-v3';
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
    return;
  }
  // Network first; the cache is only used when offline. Page routes fall back to index.html.
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || (req.mode === 'navigate' ? caches.match('/index.html') : Response.error())))
  );
});

self.addEventListener('push', (event) => {
  // Always show something: Chrome may drop push for sites that receive pushes without a notification.
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    try { data = { body: event.data.text() }; } catch (e2) { data = {}; }
  }
  if (!data || typeof data !== 'object') data = { body: String(data || '') };
  const title = String(data.title || 'MyAppsUptime');
  const options = {
    body: String(data.body || ''),
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    requireInteraction: !!data.require_interaction,
    data: { url: data.url || '/' },
  };
  if (data.tag) {
    options.tag = String(data.tag);
    options.renotify = true;  // with the same tag Chrome otherwise replaces the old one silently
  }
  event.waitUntil(
    self.registration.showNotification(title, options)
      .catch(() => self.registration.showNotification(title, { body: options.body, data: options.data }))
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  let target = new URL('/', self.location.origin);
  try {
    const wanted = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin);
    if (wanted.origin === self.location.origin) target = wanted;
  } catch (e) { /* keep "/" */ }
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      for (const w of wins) {
        if (new URL(w.url).origin === self.location.origin && 'focus' in w) {
          return w.navigate(target.href).then((c) => (c || w).focus()).catch(() => w.focus());
        }
      }
      return self.clients.openWindow(target.href);
    })
  );
});
