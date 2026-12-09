importScripts('cdn-fallback.js', 'game-load.js');

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const request = event.request;
  const urls = cdnFallbackUrls(request);
  if (urls.length) {
    event.respondWith(countedGameResponse(event, () => fetchWithCdnFallback(request, urls)));
    return;
  }
  const mirrors = githubRawMirrors(request);
  if (mirrors.length) {
    event.respondWith(countedGameResponse(event, () => fetchGithubRaw(request, mirrors)));
    return;
  }
  if (request.method === 'GET' && request.mode !== 'navigate' && gameIdOfUrl(request.url)) {
    event.respondWith(countedGameResponse(event, () => fetch(request)));
  }
});
