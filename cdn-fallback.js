const CDN_MIRRORS = [
  "https://cdn.jsdelivr.net",
  "https://cdn.statically.io",
  "https://fastly.jsdelivr.net",
  "https://gcore.jsdelivr.net",
];
function cdnFallbackUrls(request) {
  if (!['GET', 'HEAD'].includes(request.method) || request.mode === 'navigate') return [];
  const url = new URL(request.url);
  if (!CDN_MIRRORS.includes(url.origin) && url.origin !== 'https://unpkg.com') return [];
  const path = url.origin === 'https://unpkg.com' ? '/npm' + url.pathname : url.pathname;
  if (!/^\/(?:gh|npm|combine)\//.test(path)) return [];
  const mirrors = path.startsWith('/combine/')
    ? CDN_MIRRORS.filter((origin) => origin !== 'https://cdn.statically.io')
    : CDN_MIRRORS;
  const urls = [url.href, ...mirrors.map((origin) => {
    const mirrorPath = origin === 'https://cdn.statically.io'
      ? path.replace(/^\/gh\/([^/]+)\/([^/@]+)(?=\/|$)/, '/gh/$1/$2@HEAD')
      : path;
    return origin + mirrorPath + url.search;
  })];
  if (path.startsWith('/npm/')) urls.push('https://unpkg.com' + path.slice(4) + url.search);
  return [...new Set(urls)];
}

const GH_BLOCKED = new Set();
const RAW_TYPES = {
  js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json',
  html: 'text/html', htm: 'text/html', xml: 'application/xml', txt: 'text/plain', wasm: 'application/wasm',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', ico: 'image/x-icon', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav',
  m4a: 'audio/mp4', mp4: 'video/mp4', webm: 'video/webm', woff: 'font/woff', woff2: 'font/woff2',
  ttf: 'font/ttf', otf: 'font/otf', zip: 'application/zip',
};

function githubRawFor(url) {
  if (!CDN_MIRRORS.includes(url.origin)) return null;
  const match = /^\/gh\/([^/]+)\/([^/@]+)(?:@([^/]+))?\/(.+[^/])$/.exec(url.pathname);
  if (!match) return null;
  const [, owner, repo, ref, path] = match;
  const branch = !ref || ref === 'latest' ? 'HEAD' : ref;
  return { owner, href: `${GITHUB_RAW}/${owner}/${repo}/${branch}/${path}` };
}

async function fetchFromGithub(request, raw) {
  const headers = new Headers();
  if (request.headers.has('Range')) headers.set('Range', request.headers.get('Range'));
  const response = await fetch(raw.href, {
    method: request.method,
    headers,
    mode: 'cors',
    credentials: 'omit',
    cache: request.cache,
    signal: request.signal,
  });
  if (!response.ok) return response;
  const extension = (/\.([a-z0-9]+)$/i.exec(new URL(raw.href).pathname)?.[1] ?? '').toLowerCase();
  const out = new Headers({
    'Content-Type': RAW_TYPES[extension] ?? 'application/octet-stream',
    'Access-Control-Allow-Origin': '*',
  });
  for (const name of ['Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag']) {
    const value = response.headers.get(name);
    if (value) out.set(name, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: out });
}

async function blockedNotice(response) {
  if (response.status !== 403) return false;
  try {
    return (await response.clone().text()).includes('is blocked');
  } catch {
    return false;
  }
}

async function fetchWithCdnFallback(request, urls) {
  const raw = githubRawFor(new URL(request.url));
  if (raw && GH_BLOCKED.has(raw.owner)) return fetchFromGithub(request, raw);
  let failedResponse;
  let failedError;
  for (const url of urls) {
    if (request.signal.aborted) throw request.signal.reason;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(new Request(url, {
        method: request.method,
        headers: request.headers,
        mode: 'cors',
        credentials: 'omit',
        cache: request.cache,
        redirect: 'follow',
        integrity: request.integrity,
        referrerPolicy: request.referrerPolicy,
        signal: AbortSignal.any([request.signal, controller.signal]),
      }));
      if (response.ok) {
        if (failedResponse?.body) await failedResponse.body.cancel();
        return response;
      }
      const blocked = raw && (await blockedNotice(response));
      if (!failedResponse) failedResponse = response;
      else if (response.body) await response.body.cancel();
      if (blocked) {
        GH_BLOCKED.add(raw.owner);
        break;
      }
    } catch (error) {
      failedError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  if (raw) {
    try {
      const response = await fetchFromGithub(request, raw);
      if (response.ok) {
        if (failedResponse?.body) await failedResponse.body.cancel();
        return response;
      }
      if (response.body) await response.body.cancel();
    } catch (error) {
      if (request.signal.aborted) throw error;
    }
  }
  if (failedResponse) return failedResponse;
  throw failedError;
}

const GITHUB_RAW = 'https://raw.githubusercontent.com';
const RAW_MIRRORS = ['https://cdn.jsdelivr.net', 'https://fastly.jsdelivr.net', 'https://gcore.jsdelivr.net'];
const RAW_DOWN_MS = 10 * 60 * 1000;
const RAW_HOLD_BYTES = 96 * 1024 * 1024;
let rawDownUntil = 0;
const rawHeld = new Map();
let rawHeldBytes = 0;

function githubRawMirrors(request) {
  if (!['GET', 'HEAD'].includes(request.method) || request.mode === 'navigate') return [];
  const url = new URL(request.url);
  if (url.origin !== GITHUB_RAW) return [];
  const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
  if (!match) return [];
  const [, owner, repo, ref, path] = match;
  return RAW_MIRRORS.map((origin) => `${origin}/gh/${owner}/${repo}@${ref}/${path}${url.search}`);
}

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec((header || '').trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  const start = match[1] === '' ? Math.max(0, size - Number(match[2])) : Number(match[1]);
  const end = match[1] === '' || match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  return start <= end && start < size ? { start, end } : { start: size, end: size - 1 };
}

function holdRaw(key, entry) {
  rawHeld.delete(key);
  rawHeld.set(key, entry);
  rawHeldBytes += entry.bytes.byteLength;
  for (const [oldKey, old] of rawHeld) {
    if (rawHeldBytes <= RAW_HOLD_BYTES || oldKey === key) break;
    if (old instanceof Promise) continue;
    rawHeld.delete(oldKey);
    rawHeldBytes -= old.bytes.byteLength;
  }
}

async function wholeFromMirrors(mirrors) {
  const key = mirrors[0];
  const held = rawHeld.get(key);
  if (held instanceof Promise) return held;
  if (held) {
    rawHeld.delete(key);
    rawHeld.set(key, held);
    return held;
  }
  const loading = (async () => {
    let failed;
    for (const url of mirrors) {
      try {
        const response = await fetch(url, { mode: 'cors', credentials: 'omit', cache: 'force-cache' });
        if (response.ok) {
          return { bytes: new Uint8Array(await response.arrayBuffer()), type: response.headers.get('Content-Type') };
        }
        failed = new Error(`HTTP ${response.status} from ${new URL(url).hostname}`);
      } catch (error) {
        failed = error;
      }
    }
    throw failed;
  })();
  rawHeld.set(key, loading);
  try {
    const entry = await loading;
    rawHeld.delete(key);
    holdRaw(key, entry);
    return entry;
  } catch (error) {
    rawHeld.delete(key);
    throw error;
  }
}

function rawUsable(request, response) {
  if (new URL(response.url || request.url).origin !== GITHUB_RAW) return false;
  return request.headers.has('Range') ? response.status === 206 : response.ok;
}

async function fetchGithubRaw(request, mirrors) {
  if (Date.now() >= rawDownUntil) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(request, { signal: AbortSignal.any([request.signal, controller.signal]) });
      if (rawUsable(request, response) || response.status === 404) return response;
      if (response.body) await response.body.cancel();
      rawDownUntil = Date.now() + RAW_DOWN_MS;
    } catch (error) {
      if (request.signal.aborted) throw error;
      rawDownUntil = Date.now() + RAW_DOWN_MS;
    } finally {
      clearTimeout(timer);
    }
  }
  const { bytes, type } = await wholeFromMirrors(mirrors);
  const headers = {
    'Content-Type': type || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
  };
  const range = request.headers.has('Range') ? parseRange(request.headers.get('Range'), bytes.byteLength) : null;
  if (!range) {
    return new Response(request.method === 'HEAD' ? null : bytes, {
      status: 200,
      headers: { ...headers, 'Content-Length': String(bytes.byteLength) },
    });
  }
  if (range.start >= bytes.byteLength) {
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${bytes.byteLength}` } });
  }
  const body = bytes.subarray(range.start, range.end + 1);
  return new Response(request.method === 'HEAD' ? null : body, {
    status: 206,
    headers: {
      ...headers,
      'Content-Length': String(body.byteLength),
      'Content-Range': `bytes ${range.start}-${range.end}/${bytes.byteLength}`,
    },
  });
}
