// WebPhoto service worker: makes the app installable and receives photos
// shared to it from other apps (Android share sheet → "WebPhoto").
// Pages and API calls always go to the network so the library is never stale.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname === '/share-target') e.respondWith(receiveShare(e.request));
});

async function receiveShare(request) {
  // Only the OS share sheet (or this site) may hand us files; ignore cross-site form posts.
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'none' && site !== 'same-origin') return Response.redirect('/backup', 303);
  try {
    const form = await request.formData();
    const cache = await caches.open('wp-share');
    let i = 0;
    for (const file of form.getAll('media')) {
      if (!(file instanceof File)) continue;
      await cache.put(`/__shared/${Date.now()}-${i++}`, new Response(file, {
        headers: { 'content-type': file.type || 'application/octet-stream', 'x-name': encodeURIComponent(file.name), 'x-modified': String(file.lastModified || Date.now()) },
      }));
    }
  } catch {}
  return Response.redirect('/backup?shared=1', 303);
}
