// Всё, что веб-версии даёт браузер: база, файлы, сеть, голос, видео.
// Kotlin обращается сюда через глобальный объект Elli (см. platform/Host.kt).
import { inflateSync } from './lib/fflate.js';

const files = new Map();          // путь → Uint8Array; копия того, что лежит в IndexedDB
const texts = new Map();          // небольшие файлы приложения: грамматика, версия словаря
const fonts = new Map();
const bases = [];                 // открытые базы
const writes = new Set();         // записи, которые ещё не легли на диск
let sqlite, storage = null, dictionary = null;

// ---------- Хранилище ----------
function openStorage() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('ellinika', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function loadFiles() {
  return new Promise((resolve, reject) => {
    const cursor = storage.transaction('files').objectStore('files').openCursor();
    cursor.onsuccess = () => {
      const at = cursor.result;
      if (!at) return resolve();
      files.set(at.key, at.value);
      at.continue();
    };
    cursor.onerror = () => reject(cursor.error);
  });
}

function store(path, bytes) {
  if (!storage) return;
  const change = storage.transaction('files', 'readwrite', { durability: 'strict' });
  const place = change.objectStore('files');
  if (bytes) place.put(bytes, path); else place.delete(path);
  const failed = () => note('Данные не сохранились: ' + (change.error?.message ?? 'нет места'));
  change.onerror = failed;
  const written = new Promise((done) => {
    change.oncomplete = done;
    change.onabort = () => { failed(); done(); };
  });
  writes.add(written);
  written.then(() => writes.delete(written));
}

/** Safari не пишет текст ошибки в stack, поэтому он идёт отдельной строкой. */
function describe(error) {
  if (!error?.stack) return String(error?.message ?? error);
  const title = `${error.name}: ${error.message}`;
  return `${title}\n${navigator.userAgent}\n${measures()}\n${error.stack}`;
}

// ---------- Размеры текста ----------
// Больше этого Compose не принимает и роняет весь экран. На айфоне движок текста иногда
// отвечает непомерным числом, поэтому ответ проверяется по пути (подключает сборка).
const LARGEST = 200000;
const odd = [];
let sample = '';

function sane(name, measure) {
  const fits = (value) => value >= 0 && value <= LARGEST;
  return (paragraph) => {
    const first = measure(paragraph);
    if (fits(first)) return first;
    const second = measure(paragraph);
    if (odd.length < 5) odd.push(`${name}: ${first}, повторно ${second}`);
    if (fits(second)) return second;
    return second > LARGEST ? LARGEST : 0;
  };
}

/** Что известно об измерениях: идёт в запись о сбое. */
const measures = () => [`dpr ${devicePixelRatio}, ${innerWidth}×${innerHeight}`, sample, ...odd].join('; ');

function note(text) {
  const moment = new Date().toLocaleString('ru');
  try { localStorage.setItem('last-crash', `${moment}\n\n${text}`); } catch { /* хранилище закрыто */ }
  console.error(text);
}

// ---------- База ----------
const encoder = new TextEncoder();

/** Ячейки идут одной строкой: тип, длина, двоеточие, значение. */
function cell(value) {
  if (value === null || value === undefined) return 'n0:';
  if (typeof value === 'bigint') { const s = value.toString(); return `i${s.length}:${s}`; }
  if (typeof value === 'number') { const s = String(value); return `d${s.length}:${s}`; }
  const s = String(value);
  return `s${s.length}:${s}`;
}

function cells(text) {
  const out = [];
  for (let at = 0; at < text.length;) {
    const colon = text.indexOf(':', at);
    const end = colon + 1 + Number(text.slice(at + 1, colon));
    const raw = text.slice(colon + 1, end);
    const kind = text[at];
    out.push(kind === 'n' ? null : kind === 'i' ? BigInt(raw) : kind === 'd' ? Number(raw) : raw);
    at = end;
  }
  return out;
}

function attach(db, bytes, readOnly) {
  const { capi, wasm } = sqlite;
  const place = wasm.allocFromTypedArray(bytes);
  adopt(db, place, bytes.byteLength, readOnly);
}

function adopt(db, place, size, readOnly) {
  const { capi } = sqlite;
  const flags = capi.SQLITE_DESERIALIZE_FREEONCLOSE |
    (readOnly ? capi.SQLITE_DESERIALIZE_READONLY : capi.SQLITE_DESERIALIZE_RESIZEABLE);
  db.checkRc(capi.sqlite3_deserialize(db.pointer, 'main', place, size, size, flags));
}

function save(base) {
  clearTimeout(base.timer);
  base.timer = 0;
  if (!base.dirty) return;
  // Посреди транзакции снимок делать нельзя: подождём её конца.
  if (!sqlite.capi.sqlite3_get_autocommit(base.db.pointer)) return later(base);
  base.dirty = false;
  const bytes = sqlite.capi.sqlite3_js_db_export(base.db.pointer);
  files.set(base.path, bytes);
  store(base.path, bytes);
}

function later(base) {
  if (!base.timer) base.timer = setTimeout(() => save(base), 250);
}

export function saveAll() { for (const base of bases) if (base) save(base); }

/** Сохраняет всё и ждёт, пока оно ляжет на диск. */
export async function flush() {
  saveAll();
  await Promise.all(writes);
}

function step(id, sql, args, collect) {
  const base = bases[id];
  const statement = base.db.prepare(sql);
  try {
    const { capi } = sqlite;
    cells(args).forEach((value, i) => {
      if (typeof value === 'bigint') {
        base.db.checkRc(capi.sqlite3_bind_int64(statement.pointer, i + 1, value));
      } else if (typeof value === 'number') {
        base.db.checkRc(capi.sqlite3_bind_double(statement.pointer, i + 1, value));
      } else {
        statement.bind(i + 1, value);
      }
    });
    let out = '';
    const width = statement.columnCount;
    while (statement.step()) {
      if (!collect) continue;
      for (let i = 0; i < width; i++) {
        const type = capi.sqlite3_column_type(statement.pointer, i);
        out += cell(type === capi.SQLITE_INTEGER ? BigInt(capi.sqlite3_column_int64(statement.pointer, i))
          : type === capi.SQLITE_NULL ? null
          : type === capi.SQLITE_FLOAT ? capi.sqlite3_column_double(statement.pointer, i)
          : capi.sqlite3_column_text(statement.pointer, i));
      }
    }
    return `=${width}:${out}`;
  } finally {
    statement.finalize();
  }
}

// ---------- Голос ----------
function greekVoice() {
  const all = speechSynthesis.getVoices().filter((v) => v.lang.toLowerCase().startsWith('el'));
  return all.find((v) => /premium|enhanced/i.test(v.voiceURI)) ?? all[0] ?? null;
}

// ---------- Возврат назад: движением от края или кнопкой браузера ----------
const backs = [];
let guarded = false;
function guard() {
  if (guarded || !backs.length) return;
  guarded = true;
  history.pushState({ ellinika: true }, '');
}

let recognition = null;

const Elli = {
  // База
  dbOpen(path, readOnly) {
    const db = new sqlite.oo1.DB(':memory:', 'c');
    if (path === 'dict.db') {
      if (!dictionary) throw new Error('словарь не загружен');
      adopt(db, dictionary.place, dictionary.size, true);
      dictionary = null;
    } else if (files.get(path)?.byteLength) {
      attach(db, files.get(path), readOnly);
    }
    return bases.push({ path, db, readOnly, dirty: false, timer: 0 }) - 1;
  },
  dbRun(id, sql, args) {
    try {
      step(id, sql, args, false);
      const base = bases[id];
      if (!base.readOnly) { base.dirty = true; later(base); }
      return '';
    } catch (error) { return error.message || 'сбой базы'; }
  },
  dbQuery(id, sql, args) {
    try { return step(id, sql, args, true); } catch (error) { return '!' + (error.message || 'сбой базы'); }
  },
  dbClose(id) {
    save(bases[id]);
    bases[id].db.close();
    bases[id] = null;
  },

  // Файлы
  assetText: (name) => texts.get(name) ?? null,
  font: (name) => fonts.get(name),
  fileExists: (path) => files.has(path),
  fileRead: (path) => files.get(path) ?? null,
  fileWrite(path, bytes) { files.set(path, bytes); store(path, bytes); },
  fileDelete(path) { const had = files.delete(path); store(path, null); return had; },
  fileMove(from, to) {
    const bytes = files.get(from);
    if (!bytes) return false;
    Elli.fileWrite(to, bytes);
    Elli.fileDelete(from);
    return true;
  },
  newBytes: (size) => new Uint8Array(size),
  byteAt: (bytes, at) => bytes[at],
  setByte(bytes, at, value) { bytes[at] = value; },
  sizeOf: (bytes) => bytes.length,
  inflate(bytes, size) {
    try {
      const out = inflateSync(bytes, { out: new Uint8Array(size) });
      return out.length === size ? out : null;
    } catch { return null; }
  },
  decode: (bytes, encoding) => new TextDecoder(encoding).decode(bytes),

  pickFile(onPicked) {
    const input = document.createElement('input');
    input.type = 'file';
    input.style.display = 'none';
    input.onchange = async () => {
      const file = input.files[0];
      input.remove();
      if (file) onPicked(file.name, new Uint8Array(await file.arrayBuffer()));
    };
    input.oncancel = () => input.remove();
    document.body.append(input);
    input.click();
  },
  /** Меню «Поделиться», где есть «Сохранить в Файлы»; без него — обычная загрузка. */
  async exportFile(name, bytes) {
    const file = new File([bytes], name, { type: 'application/json' });
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return true;
      } catch (error) {
        if (error.name === 'AbortError') return false;
      }
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    return true;
  },

  // Сеть
  async http(method, url, headers, payload, timeout) {
    const list = JSON.parse(headers);
    const response = await fetch(url, {
      method, headers: list, body: payload ?? undefined,
      signal: AbortSignal.timeout(timeout * 1000),
      credentials: 'omit', referrerPolicy: 'no-referrer',
    });
    return response.status + '\n' + await response.text();
  },

  // Время
  now: () => Date.now(),
  ticks: () => performance.now(),
  startOfDay: () => new Date().setHours(0, 0, 0, 0),
  datePart(time, part) {
    const d = new Date(time);
    return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()][part];
  },

  // Приложение
  sane,
  sample(text) { sample = text; },
  lastCrash() { try { return localStorage.getItem('last-crash'); } catch { return null; } },
  forgetCrash() { try { localStorage.removeItem('last-crash'); } catch { /* нечего стирать */ } },
  watchCrashes() {
    addEventListener('error', (e) => note(describe(e.error ?? e.message)));
    addEventListener('unhandledrejection', (e) => note(describe(e.reason)));
  },
  onHidden(action) {
    const listener = () => { if (document.visibilityState === 'hidden') action(); };
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
  },
  pushBack(action) {
    backs.push(action);
    guard();
    return () => { const at = backs.indexOf(action); if (at >= 0) backs.splice(at, 1); };
  },
  call(action) { action(); },
  started() { dispatchEvent(new Event('ellinika-started')); },

  // Озвучка
  hasVoice: () => 'speechSynthesis' in globalThis && greekVoice() !== null,
  onVoices(action) {
    if (!('speechSynthesis' in globalThis)) return;
    speechSynthesis.addEventListener?.('voiceschanged', action);
    setTimeout(action, 1000);
  },
  speak(text, rate) {
    speechSynthesis.cancel();
    const phrase = new SpeechSynthesisUtterance(text);
    phrase.lang = 'el-GR';
    phrase.voice = greekVoice();
    phrase.rate = rate;
    globalThis.__phrase = phrase; // иначе браузер может собрать её как мусор на полуслове
    speechSynthesis.speak(phrase);
  },
  hush() { if ('speechSynthesis' in globalThis) speechSynthesis.cancel(); },

  // Голосовой ввод
  canListen: () => 'webkitSpeechRecognition' in globalThis || 'SpeechRecognition' in globalThis,
  listen(lang, onText, onEnd) {
    const Engine = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
    const engine = new Engine();
    recognition = engine;
    engine.lang = lang;
    engine.continuous = true;
    engine.interimResults = true;
    let failure = '';
    engine.onresult = (event) => {
      let text = '', final = true;
      for (const result of event.results) { text += result[0].transcript; final &&= result.isFinal; }
      onText(text, final);
    };
    engine.onerror = (event) => { failure = event.error; };
    engine.onend = () => onEnd(failure);
    try { engine.start(); } catch (error) { onEnd(error.name); }
  },
  stopListening() { recognition?.stop(); },
  dropListening() {
    if (!recognition) return;
    recognition.onresult = recognition.onend = null;
    recognition.abort();
    recognition = null;
  },

  // Видео
  video(id, seconds, onTime) {
    const frame = document.createElement('iframe');
    const query = new URLSearchParams({
      enablejsapi: '1', playsinline: '1', rel: '0', hl: 'ru', start: String(seconds), origin: location.origin,
    });
    frame.src = `https://www.youtube-nocookie.com/embed/${id}?${query}`;
    frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
    frame.referrerPolicy = 'strict-origin-when-cross-origin';
    frame.style.cssText = 'border:0;width:100%;height:100%;background:#000';
    let time = seconds, paused = true;
    const hello = () => frame.contentWindow?.postMessage(JSON.stringify({ event: 'listening', id: 1 }), '*');
    const greeting = setInterval(hello, 500);
    frame.__listener = (event) => {
      if (event.source !== frame.contentWindow || typeof event.data !== 'string') return;
      let data;
      try { data = JSON.parse(event.data); } catch { return; }
      const info = data.info;
      if (!info || typeof info !== 'object') return;
      clearInterval(greeting);
      if (typeof info.currentTime === 'number') time = info.currentTime;
      if (typeof info.playerState === 'number') paused = info.playerState !== 1;
      onTime(time, paused);
    };
    frame.__greeting = greeting;
    addEventListener('message', frame.__listener);
    return frame;
  },
  videoCommand(frame, name, args) {
    frame.contentWindow?.postMessage(JSON.stringify({ event: 'command', func: name, args: JSON.parse(args) }), '*');
  },
  videoClose(frame) {
    clearInterval(frame.__greeting);
    removeEventListener('message', frame.__listener);
    frame.src = 'about:blank';
  },
};
globalThis.Elli = Elli;

/** Распаковывает словарь сразу в память базы: второй копии на 80 МБ не возникает. */
async function unpack(packed) {
  const whole = new Blob([packed]);
  const size = new DataView(await whole.slice(-4).arrayBuffer()).getUint32(0, true);
  const place = sqlite.wasm.alloc(size);
  const reader = whole.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  let at = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    sqlite.wasm.heap8u().set(value, Number(place) + at);
    at += value.length;
  }
  if (at !== size) throw new Error('словарь скачался не полностью');
  dictionary = { place, size };
}

/** read(имя) отдаёт файл приложения; persistent выключают тесты. */
export async function boot({ read, initSqlite, fontNames = [], persistent = true }) {
  const text = async (name) => texts.set(name, new TextDecoder().decode(await read(name)));
  if (persistent) storage = await openStorage();
  await Promise.all([
    persistent && loadFiles(),
    text('grammar.json'),
    ...fontNames.map(async (name) => fonts.set(name, await read(`fonts/${name}.ttf`))),
    (async () => {
      const version = text('dict.version');
      const [engine] = await Promise.all([initSqlite(), version]);
      sqlite = engine;
      await unpack(await read('dict.db.pack?v=' + encodeURIComponent(texts.get('dict.version').trim())));
    })(),
  ]);
  if (!persistent) return;
  addEventListener('pagehide', saveAll);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveAll(); });
  addEventListener('popstate', () => {
    guarded = false;
    backs.at(-1)?.();
    setTimeout(guard, 300);
  });
  // Просим не вычищать данные, когда на телефоне кончается место.
  navigator.storage?.persist?.().catch(() => {});
}
