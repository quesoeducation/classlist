importScripts('cdn-fallback.js');

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const urls = cdnFallbackUrls(event.request);
  if (urls.length) {
    event.respondWith(fetchWithCdnFallback(event.request, urls));
    return;
  }
  const mirrors = githubRawMirrors(event.request);
  if (mirrors.length) event.respondWith(fetchGithubRaw(event.request, mirrors));
});