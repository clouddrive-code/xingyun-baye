// Reconstructed 2026-12-29 from the deployed service worker (logic preserved;
// formatting restored). VERSION and hashed asset names are as deployed.
const VERSION = "468df48c151c";
const CACHE = 'nebula-1793246832926-' + VERSION;
const PRECACHE = [
  "/",
  "/assets/app/app.85789d9c8f58.css",
  "/assets/app/app.85789d9c8f58.js",
  "/assets/fonts/xingyun-sc.6c6bc3a1fc77.woff2",
  "/icons/icon-192.png",
  "/manifest.webmanifest",
  "/assets/art/brand/loading.webp?v=5e79a06baa",
  "/assets/art/hero/training-simulator.webp?v=5e79a06baa",
];

const OFFLINE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>暂时离线 · 星云霸业</title></head><body><h1>暂时无法连接</h1><p>星区信号中断。恢复网络后刷新即可继续指挥。</p></body></html>`;

const cacheable = res => !!res && res.ok && (res.type === 'basic' || res.type === 'default');
const put = async (cache, key, res) => { if (cacheable(res)) await cache.put(key, res.clone()); };
const offline = () => new Response(OFFLINE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });

const matchAny = async request => {
  for (const key of await caches.keys()) {
    if (!key.startsWith('nebula-')) continue;
    const hit = await (await caches.open(key)).match(request);
    if (hit) return hit;
  }
  return null;
};

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(PRECACHE.map(async url => {
      try {
        const res = await fetch(url);
        await put(cache, url, res);
      } catch {}
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = (await caches.keys()).filter(key => key.startsWith('nebula-'));
    const older = keys.filter(key => key !== CACHE && /^nebula-\d+-/.test(key))
      .sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]));
    const keep = new Set([CACHE, ...older.slice(-1)]);
    await Promise.all(keys.filter(key => !keep.has(key)).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

const navigation = async (event, url) => {
  const cache = await caches.open(CACHE);
  const root = url.pathname === '/' || url.pathname === '/index.html';
  const game = url.pathname === '/game.html';
  if (!root && !game) {
    try { return await fetch(event.request); } catch { return offline(); }
  }
  const key = game ? '/game.html' : '/';
  const cached = await cache.match(key);
  const network = fetch(event.request).then(async res => {
    if (!res.ok) return null;
    await put(cache, key, res);
    return res;
  }).catch(() => null);
  if (!cached) return (await network) || offline();
  event.waitUntil(network);
  const first = await Promise.race([network, new Promise(resolve => setTimeout(() => resolve(null), 1200))]);
  return first || cached;
};

const asset = async (event, url) => {
  const cache = await caches.open(CACHE);
  const cached = (await cache.match(event.request)) || (await matchAny(event.request));
  const hashed = url.pathname.startsWith('/assets/app/') || url.pathname.startsWith('/assets/fonts/');
  if (hashed && cached) return cached;
  const network = fetch(event.request).then(async res => {
    if (!res.ok) return null;
    await put(cache, event.request, res);
    return res;
  }).catch(() => null);
  if (cached) {
    event.waitUntil(network);
    return cached;
  }
  return (await network) || new Response('', { status: 504, statusText: 'Gateway Timeout' });
};

const other = async event => {
  const cache = await caches.open(CACHE);
  const cached = (await cache.match(event.request)) || (await matchAny(event.request));
  const network = fetch(event.request).then(async res => {
    if (!res.ok) return null;
    await put(cache, event.request, res);
    return res;
  }).catch(() => null);
  if (cached) {
    event.waitUntil(network);
    return cached;
  }
  return (await network) || new Response('', { status: 504, statusText: 'Gateway Timeout' });
};

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('range')) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (request.mode === 'navigate') {
    event.respondWith(navigation(event, url));
    return;
  }
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(asset(event, url));
    return;
  }
  event.respondWith(other(event));
});
