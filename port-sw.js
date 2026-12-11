importScripts('cdn-fallback.js', 'game-load.js', 'port-epoxy.js', 'port-wisp.js');

const CFG = JSON.parse(new URL(location.href).searchParams.get('c') || '{}');
const SCOPE = self.registration.scope;
const SCOPE_PATH = new URL(SCOPE).pathname;
const CACHE = 'port-' + SCOPE_PATH;
const LOCAL = new URL(CFG.base || '/', location.href).origin === location.origin;
const CACHE_MAX = 6 * 1048576;
const WHOLE_MAX = 64 * 1048576;
const REWRITE_MAX = 8 * 1048576;
const TEXT = /\.(html?|js|mjs|css|json|webmanifest)$/i;
const TYPES = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', js: 'text/javascript', mjs: 'text/javascript',
  css: 'text/css', json: 'application/json', wasm: 'application/wasm', png: 'image/png', jpg: 'image/jpeg',
  jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm', woff: 'font/woff',
  woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', txt: 'text/plain; charset=utf-8', xml: 'application/xml',
  map: 'application/json', webmanifest: 'application/manifest+json',
};
const IDB_PREFIX = 'var P=' + JSON.stringify(CFG.id + ':') + ';var F=IDBFactory.prototype,op=F.open,del=F.deleteDatabase,dbs=F.databases;'
  + 'F.open=function(n){var a=[].slice.call(arguments);a[0]=P+n;return op.apply(this,a)};'
  + 'F.deleteDatabase=function(n){var a=[].slice.call(arguments);a[0]=P+n;return del.apply(this,a)};'
  + 'if(dbs)F.databases=function(){return dbs.call(this).then(function(l){return l.filter(function(d){return d.name.indexOf(P)===0}).map(function(d){return{name:d.name.slice(P.length),version:d.version}})})};';
const SHIM = '<script>(function(){' + (CFG.prefix === false ? '' : IDB_PREFIX)
  + 'var S=navigator.serviceWorker;if(S){S.register=function(){return S.ready};S.getRegistration=function(){return S.ready}}})();</script>';

const WISP = new URL(location.href).searchParams.get('w') || (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/';
const WISP_DOWN_MS = 5 * 60 * 1000;
const WISP_HEADERS_MS = 30000;
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
const directFetch = self.fetch.bind(self);
let wispClient = null;
let wispDownUntil = 0;
let wispFailures = 0;

function wisp() {
  if (!wispClient) {
    wispClient = (async () => {
      const client = new EpoxyTransport.default({ wisp: WISP });
      await client.init();
      return client;
    })();
    wispClient.catch(() => {
      wispClient = null;
    });
  }
  return wispClient;
}

function settle(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    let timer = setTimeout(() => reject(new Error('no answer through Wisp')), WISP_HEADERS_MS);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

async function viaWisp(request, client) {
  const headers = [];
  request.headers.forEach((value, name) => {
    if (name !== 'accept-encoding') headers.push([name, value]);
  });
  headers.push(['accept-encoding', 'identity']);
  let target = new URL(request.url);
  for (let hop = 0; hop < 10; hop++) {
    const answer = await client.request(target, request.method, null, headers);
    const moved = answer.headers.find(([name]) => name.toLowerCase() === 'location');
    if (request.redirect !== 'manual' && moved && [301, 302, 303, 307, 308].includes(answer.status)) {
      target = new URL(moved[1], target);
      continue;
    }
    const encoded = answer.headers.some(([name, value]) => name.toLowerCase() === 'content-encoding' && value !== 'identity');
    const out = new Headers();
    for (const [name, value] of answer.headers) {
      const key = name.toLowerCase();
      if (encoded && (key === 'content-encoding' || key === 'content-length')) continue;
      try {
        out.append(name, value);
      } catch {}
    }
    out.set('Cross-Origin-Resource-Policy', 'cross-origin');
    out.set('Access-Control-Allow-Origin', '*');
    const body = request.method === 'HEAD' || NULL_BODY.has(answer.status) ? null : answer.body;
    return new Response(body, { status: answer.status, statusText: answer.statusText, headers: out });
  }
  throw new Error('too many redirects');
}

self.fetch = async (input, init) => {
  if (input instanceof Request && input.mode === 'navigate') return directFetch(input, init);
  const request = new Request(input, init);
  const url = new URL(request.url);
  const remote = url.origin !== location.origin && /^https?:$/.test(url.protocol);
  if (!remote || (request.method !== 'GET' && request.method !== 'HEAD') || Date.now() < wispDownUntil) return directFetch(request);
  let client;
  try {
    client = await settle(wisp(), request.signal);
  } catch (error) {
    if (request.signal.aborted) throw error;
    wispDownUntil = Date.now() + WISP_DOWN_MS;
    return directFetch(request);
  }
  try {
    const response = await settle(viaWisp(request, client), request.signal);
    wispFailures = 0;
    return response;
  } catch (error) {
    if (request.signal.aborted) throw error;
    if (++wispFailures >= 3) wispDownUntil = Date.now() + WISP_DOWN_MS;
    return directFetch(request);
  }
};

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'build-version' && event.ports[0]) event.ports[0].postMessage(CFG.build);
});
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== location.origin) {
    const local = mapped(url);
    if (local !== null && (request.method === 'GET' || request.method === 'HEAD')) {
      event.respondWith(serve(request, local));
      return;
    }
    const urls = cdnFallbackUrls(request);
    if (urls.length) {
      event.respondWith(fetchWithCdnFallback(request, urls).then(counted));
      return;
    }
    const mirrors = githubRawMirrors(request);
    if (mirrors.length) {
      event.respondWith(fetchGithubRaw(request, mirrors).then(counted));
      return;
    }
    if ((request.method === 'GET' || request.method === 'HEAD') && /^https?:$/.test(url.protocol)) event.respondWith(fetch(request).then(counted));
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return;
  if (!url.pathname.startsWith(SCOPE_PATH)) {
    if (CFG.root && !url.pathname.startsWith('/api/')) event.respondWith(serve(request, decodeURIComponent(url.pathname.slice(1))));
    return;
  }
  let rel = decodeURIComponent(url.pathname.slice(SCOPE_PATH.length));
  rel = rel.split('/').filter((part, i, all) => part !== '' || i === all.length - 1).join('/');
  if (rel === '' && request.mode === 'navigate') {
    event.respondWith(entry(request));
    return;
  }
  if (rel === '' && CFG.start) {
    event.respondWith(Response.redirect(SCOPE + CFG.start, 302));
    return;
  }
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  event.respondWith(serve(request, rel));
});

async function entry(request) {
  try {
    const launcher = await fetch(request.url, { cache: 'no-cache' });
    const config = /const config = (\{.*\});/.exec(await launcher.clone().text());
    if (launcher.ok && config && JSON.stringify(JSON.parse(config[1])) !== JSON.stringify(CFG)) return launcher;
  } catch {}
  return CFG.start ? Response.redirect(SCOPE + CFG.start, 302) : serve(request, 'index.html');
}

function githubPath(url, owner, repo) {
  const path = decodeURIComponent(url.pathname);
  const host = url.hostname.toLowerCase();
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  if (host === 'raw.githubusercontent.com') {
    const match = path.match(/^\/([^/]+)\/([^/]+)\/[^/]+\/(.*)$/);
    return match && same(match[1], owner) && same(match[2], repo) ? match[3] : null;
  }
  if (/^(cdn|fastly|gcore)\.jsdelivr\.net$/.test(host)) {
    const match = path.match(/^\/gh\/([^/]+)\/([^/@]+)(?:@[^/]+)?\/(.*)$/);
    return match && same(match[1], owner) && same(match[2], repo) ? match[3] : null;
  }
  if (host === owner.toLowerCase() + '.github.io') {
    if (same(repo, owner + '.github.io')) return path.slice(1);
    const match = path.match(/^\/([^/]+)\/(.*)$/);
    return match && same(match[1], repo) ? match[2] : null;
  }
  return null;
}

function mapped(url) {
  for (const entry of CFG.map || []) {
    if (entry.gh) {
      const [owner, repo] = entry.gh.split('/');
      const path = githubPath(url, owner, repo);
      if (path !== null && path.startsWith(entry.from || '')) return entry.to + path.slice((entry.from || '').length);
    } else if (url.href.startsWith(entry.prefix)) {
      return entry.to + decodeURIComponent(url.href.slice(entry.prefix.length).split(/[?#]/)[0]);
    }
  }
  return null;
}

function upstream(url, method, range) {
  const request = new Request(url, { method, headers: range ? { Range: range } : {} });
  const mirrors = githubRawMirrors(request);
  return mirrors.length ? fetchGithubRaw(request, mirrors) : fetch(request);
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const GAME_ID = gameIdOfUrl(SCOPE) || CFG.id;
const counted = (response) => countGameResponse(GAME_ID, response);

let splitP = null;
function splitMap() {
  if (!splitP) {
    splitP = upstream(CFG.base + 'split.json', 'GET', null)
      .then((response) => (response.ok ? response.json() : {}))
      .catch(() => ({}));
  }
  return splitP;
}

function numbered(url, count) {
  let index = 1;
  const body = new ReadableStream({
    async pull(controller) {
      if (index > count) {
        controller.close();
        return;
      }
      for (let attempt = 0; ; attempt++) {
        try {
          const part = await upstream(url + '.part' + index, 'GET', null);
          if (!part.ok) throw new Error('part ' + index + ': ' + part.status);
          controller.enqueue(new Uint8Array(await part.arrayBuffer()));
          index++;
          return;
        } catch (error) {
          if (attempt === 4) {
            controller.error(error);
            return;
          }
          await pause(500 * (attempt + 1));
        }
      }
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
}

function assetStream(name, asset) {
  let index = 0;
  let loaded = 0;
  const notify = async (data) => {
    for (const client of await self.clients.matchAll()) client.postMessage(data);
  };
  const body = new ReadableStream({
    async pull(controller) {
      if (index === asset.parts.length) {
        controller.close();
        return;
      }
      const part = asset.parts[index++];
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await upstream(CFG.base + part.url.split('/').map(encodeURIComponent).join('/'), 'GET', null);
          if (!response.ok) throw new Error('Download failed (' + response.status + '): ' + part.url);
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.byteLength !== part.size) throw new Error('Size mismatch: ' + part.url);
          loaded += bytes.byteLength;
          controller.enqueue(bytes);
          await notify({ type: 'asset-progress', name, loaded, total: asset.size });
          return;
        } catch (error) {
          if (attempt === 3) {
            await notify({ type: 'asset-error', message: error.message });
            controller.error(error);
            return;
          }
          await pause(500 * (attempt + 1));
        }
      }
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(asset.size) } });
}

async function gzpatched(rel, url) {
  const response = await upstream(url, 'GET', null);
  if (!response.ok || !response.body) return new Response('Could not load ' + rel, { status: 502 });
  let text = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).text();
  for (const patch of CFG.gzpatch[rel]) text = text.split(patch.find).join(patch.replace);
  const bytes = new TextEncoder().encode(text);
  const headers = new Headers({ 'Content-Type': 'text/javascript', 'Content-Length': String(bytes.byteLength) });
  isolation(headers);
  return new Response(bytes, { status: 200, headers });
}

function joined(url, split) {
  let index = 0;
  let reader = null;
  const body = new ReadableStream({
    async pull(controller) {
      for (;;) {
        if (!reader) {
          if (index >= split.parts) {
            controller.close();
            return;
          }
          const part = await upstream(url + '.' + String(index++).padStart(3, '0'), 'GET', null);
          if (!part.ok || !part.body) {
            controller.error(new Error('part ' + (index - 1) + ': ' + part.status));
            return;
          }
          reader = part.body.getReader();
        }
        const chunk = await reader.read();
        if (chunk.done) {
          reader = null;
          continue;
        }
        controller.enqueue(chunk.value);
        return;
      }
    },
  });
  const headers = { 'Content-Type': url.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream' };
  if (split.size) headers['Content-Length'] = String(split.size);
  return new Response(body, { status: 200, headers });
}

async function serve(request, rel) {
  const url = (CFG.overrides && CFG.overrides[rel]) || CFG.base + rel.split('/').map(encodeURIComponent).join('/');
  const range = request.headers.get('Range');
  const method = request.method;
  if (method === 'GET' && !range) {
    if (CFG.parts && CFG.parts[rel]) return finish(countGameResponse(GAME_ID, numbered(url, CFG.parts[rel])), rel);
    if (CFG.assets && CFG.assets[rel]) return finish(countGameResponse(GAME_ID, assetStream(rel, CFG.assets[rel])), rel);
    if (CFG.gzpatch && CFG.gzpatch[rel]) return gzpatched(rel, url);
  }
  const cacheable = method === 'GET' && !range;
  let cache = null;
  if (!LOCAL) {
    try {
      cache = await caches.open(CACHE);
    } catch {}
  }
  if (cache && cacheable) {
    const hit = await cache.match(url);
    if (hit) return wants(request, rel, hit) ? rewritten(hit, rel, request) : finish(hit, rel);
  }
  let response = null;
  let length = 0;
  let whole = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      response = countGameResponse(GAME_ID, await upstream(url, method, range));
      length = Number(response.headers.get('Content-Length')) || 0;
      if (!response.ok) {
        if (response.status === 404 || attempt === 4) break;
        await pause(400 * (attempt + 1));
        continue;
      }
      if (!LOCAL && method === 'GET' && length && length < WHOLE_MAX) whole = await response.arrayBuffer();
      break;
    } catch {
      response = null;
      whole = null;
      if (attempt === 4) break;
      await pause(500 * (attempt + 1));
    }
  }
  if (!response) return new Response('Could not load ' + rel, { status: 502 });
  if (CFG.lfs && whole && whole.byteLength < 200 && new TextDecoder().decode(whole).startsWith('version https://git-lfs')) {
    try {
      response = countGameResponse(GAME_ID, await upstream(CFG.lfs + rel.split('/').map(encodeURIComponent).join('/'), method, range));
      length = Number(response.headers.get('Content-Length')) || 0;
      whole = null;
    } catch {
      return new Response('Could not load ' + rel, { status: 502 });
    }
  }
  if (response.status === 404 && method === 'GET' && !range) {
    const split = (await splitMap())[rel];
    if (split && split.parts > 0) return finish(countGameResponse(GAME_ID, joined(url, split)), rel);
  }
  if (whole) {
    const headers = new Headers(response.headers);
    headers.set('Content-Length', String(whole.byteLength));
    response = new Response(whole, { status: response.status, headers });
  }
  if (cache && cacheable && response.status === 200 && length && length < CACHE_MAX) {
    try {
      await cache.put(url, response.clone());
    } catch {}
  }
  if (response.status === 200 && wants(request, rel, response) && length < REWRITE_MAX) return rewritten(response, rel, request);
  return finish(response, rel);
}

function page(request, rel, response) {
  return request.mode === 'navigate' && /^text\/html/i.test(typeOf(rel, response));
}

function wants(request, rel, response) {
  return page(request, rel, response) || (TEXT.test(rel) && (CFG.patches || []).some((patch) => patch.file === rel));
}

function isolation(headers) {
  headers.set('Cross-Origin-Embedder-Policy', CFG.isolate && CFG.isolate !== 'credentialless' ? 'require-corp' : 'credentialless');
  if (CFG.isolate) headers.set('Cross-Origin-Opener-Policy', 'same-origin');
}

function typeOf(rel, response) {
  const name = rel.split('/').pop();
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  return TYPES[ext] || (ext ? '' : response.headers.get('Content-Type') || '');
}

async function rewritten(response, rel, request) {
  const html = page(request, rel, response);
  const type = typeOf(rel, response) || 'text/plain';
  let text = await response.text();
  for (const patch of CFG.patches || []) if (patch.file === rel) text = text.split(patch.find).join(patch.replace);
  if (html) {
    const open = /<head[^>]*>/i.exec(text) || /<html[^>]*>/i.exec(text);
    text = open ? text.slice(0, open.index + open[0].length) + SHIM + text.slice(open.index + open[0].length) : SHIM + text;
  }
  const headers = new Headers({ 'Content-Type': type });
  isolation(headers);
  return new Response(text, { status: 200, headers });
}

function finish(response, rel) {
  const headers = new Headers({ 'Content-Type': typeOf(rel, response) || 'application/octet-stream' });
  for (const name of ['Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag']) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has('Accept-Ranges')) headers.set('Accept-Ranges', 'bytes');
  isolation(headers);
  return new Response(response.status === 404 ? 'Not found' : response.body, { status: response.status, headers });
}
