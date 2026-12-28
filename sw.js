// Держит приложение на телефоне целиком, чтобы оно открывалось без интернета.
// Список файлов и версию подставляет сборка.
const FILES = ['./', '0ae4019c8417432e9ab5.wasm', '6c56c39d16176f79727d.wasm', 'app.js', 'dict.version', 'fonts/NotoSans-Medium.ttf', 'fonts/NotoSans-Regular.ttf', 'fonts/NotoSans-SemiBold.ttf', 'grammar.json', 'host.js', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'lib/fflate.js', 'lib/sqlite3.js', 'lib/sqlite3.wasm', 'manifest.webmanifest', 'start.js'];
const APP = 'app-e012ee29cffd';
const DICT = 'dictionary'; // им заведует start.js
const EXTRA = 'extra';

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP);
    await cache.addAll(FILES.map((name) => new Request(name, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (![APP, DICT, EXTRA].includes(name)) await caches.delete(name);
    await self.clients.claim();
  })());
});

async function keep(cacheName, request) {
  const cache = await caches.open(cacheName);
  const known = await cache.match(request);
  if (known) return known;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Редкие знаки, которых нет в шрифте приложения, Compose докачивает отсюда.
  if (url.hostname === 'fonts.gstatic.com') return event.respondWith(keep(EXTRA, request));
  if (url.origin !== location.origin) return;
  if (url.pathname.endsWith('/dict.db.pack')) return;
  event.respondWith((async () => {
    const cache = await caches.open(APP);
    return await cache.match(request.mode === 'navigate' ? './' : request, { ignoreSearch: true }) ?? fetch(request);
  })());
});
