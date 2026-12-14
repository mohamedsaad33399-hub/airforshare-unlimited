// ابعت يا دولي — service worker: makes the site installable as an app.
// Network-first for pages (always fresh after deploys), cache only as offline fallback.
// API calls are never cached — rooms/files live in server RAM only.
const CACHE = 'ab3t-dawly-v2';
const SHARED = 'ab3t-shared';
self.addEventListener('install', (e) => { self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== SHARED).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Share Target: files shared from other apps land here, get stashed, page uploads them into the room
  if (e.request.method === 'POST' && url.pathname === '/share') {
    e.respondWith((async () => {
      try {
        const form = await e.request.formData();
        const files = form.getAll('files').filter((f) => f && f.size);
        const cache = await caches.open(SHARED);
        for (const key of await cache.keys()) await cache.delete(key);
        let i = 0;
        for (const f of files) {
          await cache.put('/shared/' + (i++) + '/' + encodeURIComponent(f.name || 'shared-file'),
            new Response(f, { headers: { 'Content-Type': f.type || 'application/octet-stream' } }));
        }
        const text = [form.get('title'), form.get('text'), form.get('url')].filter(Boolean).join(' ');
        if (text) await cache.put('/shared/text', new Response(text));
      } catch (err) {}
      return Response.redirect('/?shared=1', 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;
  e.respondWith(
    fetch(e.request).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
      return res;
    }).catch(() => caches.match(e.request))
  );
});
