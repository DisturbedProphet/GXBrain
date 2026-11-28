self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

const scope = new URL(self.registration.scope);
const indexPath = new URL('index.html', scope).pathname;

// Authenticated pages and API responses stay on the network, including while offline.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.mode !== 'navigate' || url.origin !== scope.origin ||
      (url.pathname !== scope.pathname && url.pathname !== indexPath)) return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#111315"><title>GXBrain offline</title><body style="background:#111315;color:#f8fbfd;font:16px system-ui;padding:24px"><h1>GXBrain is offline</h1><p>Check your internet connection, then try again.</p><a href="./" style="color:#7dd3fc">Reload GXBrain</a></body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  )));
});
