// 极简 Service Worker：预缓存页面壳，断网刷新仍可打开页面并续传 IndexedDB 草稿。
// 仅缓存静态资源；/api/ 一律走网络，避免把业务状态缓存成脏数据。

const CACHE = 'ff-shell-v1';
const SHELL = ['/', '/index.html', '/styles.css', '/app.js', '/lib/idb.js'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;
  // 网络优先，失败回退缓存。
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(event.request, copy)).catch(() => {});
        return res;
      })
      .catch(() => caches.match(event.request).then((r) => r || caches.match('/index.html')))
  );
});
