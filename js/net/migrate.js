// One-time move of this browser's saved data (settings, loadouts, guest stats, device id, saved
// replays...) from the storage names the game used before it was called Zero Strike to the current
// `zs` ones. It runs before anything else reads storage (main.js imports it first) and does nothing
// once the old data is gone. Safe to delete after players have had a few months to load the game.
const OLD = 'jps', NEW = 'zs';
const OLD_DEFAULT_NAME = 'John-Paul', NEW_DEFAULT_NAME = 'Recruit';

function moveLocalStorage() {
  try {
    const old = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.startsWith(OLD + '_') || k.startsWith(OLD + '-'))) old.push(k);
    }
    for (const k of old) {
      const to = NEW + k.slice(OLD.length);
      let v = localStorage.getItem(k);
      if (to === NEW + '_char') {
        try { const c = JSON.parse(v); if (c?.name === OLD_DEFAULT_NAME) { c.name = NEW_DEFAULT_NAME; v = JSON.stringify(c); } } catch { /* keep as is */ }
      }
      if (localStorage.getItem(to) === null && v !== null) localStorage.setItem(to, v);
      localStorage.removeItem(k);
    }
  } catch { /* storage unavailable */ }
}

// Opens a database only if it already exists (aborting the upgrade stops the browser creating it).
function openExisting(name) {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(name);
      let created = false;
      req.onupgradeneeded = () => { created = true; req.transaction.abort(); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { if (created) indexedDB.deleteDatabase(name); resolve(null); };
    } catch { resolve(null); }
  });
}

function readAll(db, store) {
  return new Promise((resolve) => {
    const out = [];
    try {
      const req = db.transaction(store).objectStore(store).openCursor();
      req.onsuccess = () => { const c = req.result; if (!c) return resolve(out); out.push([c.key, c.value]); c.continue(); };
      req.onerror = () => resolve(out);
    } catch { resolve(out); }
  });
}

function writeAll(name, store, keyPath, rows) {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(store, keyPath ? { keyPath } : undefined);
      req.onerror = () => resolve(false);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(store, 'readwrite'), s = tx.objectStore(store);
          for (const [k, v] of rows) if (keyPath) s.put(v); else s.put(v, typeof k === 'string' && k.startsWith(OLD) ? NEW + k.slice(OLD.length) : k);
          tx.oncomplete = () => { db.close(); resolve(true); };
          tx.onerror = () => { db.close(); resolve(false); };
        } catch { db.close(); resolve(false); }
      };
    } catch { resolve(false); }
  });
}

async function moveDb(from, to, store, keyPath) {
  const db = await openExisting(from);
  if (!db) return;
  const rows = db.objectStoreNames.contains(store) ? await readAll(db, store) : [];
  db.close();
  if (!rows.length || await writeAll(to, store, keyPath, rows)) indexedDB.deleteDatabase(from);
}

moveLocalStorage();

// device.js and replaystore.js wait for this before opening their databases.
export const storageMoved = (async () => {
  if (typeof indexedDB === 'undefined') return;
  try {
    await moveDb(OLD, NEW, 'kv', null);
    await moveDb(OLD + '-replays', NEW + '-replays', 'replays', 'id');
  } catch { /* ignore */ }
})();
