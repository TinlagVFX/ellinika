import { boot } from './host.js';
import { t as sqlite3InitModule } from './lib/sqlite3.js';

const line = document.getElementById('status');

/** Проверка на сборщик мусора в WebAssembly: без него Kotlin в браузере не запускается. */
const modern = () => WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 95, 1, 120, 0]));

async function read(name) {
  if (name.startsWith('dict.db')) return dictionary(name);
  const response = await fetch(name);
  if (!response.ok) throw new Error(`${name}: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Словарь страница хранит сама: при первом открытии сторож офлайна (sw.js) ещё не
 * работает и сохранить его не успел бы. В адресе — версия, поэтому новый словарь
 * скачается, а старый уйдёт.
 */
async function dictionary(name) {
  const cache = await caches.open('dictionary').catch(() => null);
  const known = await cache?.match(name);
  if (known) return new Uint8Array(await known.arrayBuffer());
  const response = await fetch(name);
  if (!response.ok) throw new Error(`словарь: ${response.status}`);
  const total = Number(response.headers.get('content-length')) || 0;
  const parts = [];
  let got = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (total) line.textContent = `Загружаем словарь… ${Math.min(100, Math.round(got / total * 100))}%`;
  }
  line.textContent = 'Готовим словарь…';
  const whole = new Blob(parts);
  if (cache) {
    try {
      for (const old of await cache.keys()) await cache.delete(old);
      await cache.put(name, new Response(whole));
    } catch (error) { console.warn('словарь не сохранён:', error); }
  }
  return new Uint8Array(await whole.arrayBuffer());
}

try {
  if (!modern()) throw new Error('нужна iOS 18.2 или новее — обновите айфон в Настройках');
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((error) => console.warn('без офлайна:', error));
  }
  await boot({
    read,
    initSqlite: () => sqlite3InitModule({ print: () => {}, printErr: console.warn }),
    fontNames: ['NotoSans-Regular', 'NotoSans-Medium', 'NotoSans-SemiBold'],
  });
  const script = document.createElement('script');
  script.src = 'app.js';
  script.onerror = () => { line.textContent = 'Приложение не загрузилось. Проверьте интернет и откройте ещё раз.'; };
  document.body.append(script);
} catch (error) {
  console.error(error);
  line.textContent = 'Не открылось: ' + error.message;
}
