// GoFair service worker: shows push notifications (new requests ring even
// when GoFair is closed) and opens the app when one is tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { title: 'GoFair', body: event.data && event.data.text() }; }
  event.waitUntil((async () => {
    // If GoFair is open and on screen, the page rings by itself — don't double up.
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (wins.some(w => w.visibilityState === 'visible' && w.focused)) return;
    const urgent = data.kind === 'request' || data.kind === 'order' || data.kind === 'trip';
    await self.registration.showNotification(data.title || 'GoFair', {
      body: data.body || '',
      tag: data.tag || undefined,
      renotify: true,
      requireInteraction: urgent,
      vibrate: urgent ? [500, 200, 500, 200, 500, 200, 800] : [200, 100, 200],
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { url: data.url || '/' }
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) { if ('focus' in w) { w.postMessage({ type: 'open', url }); return w.focus(); } }
    return self.clients.openWindow(url);
  })());
});
