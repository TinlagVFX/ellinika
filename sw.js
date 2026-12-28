// Раньше отсюда страница открывалась без сети. На настоящем айфоне со второго открытия
// оставался белый экран, поэтому помощник убирает себя и свои копии файлов. Словарь
// (хранилище dictionary, им заведует start.js) и слова в IndexedDB не трогаются.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== 'dictionary') await caches.delete(name);
    await self.registration.unregister();
  })());
});
