// 极简 IndexedDB 封装。同一 origin 下的两个标签页天然共享此库，
// 因此任一页写入的未发算子都能被另一页/重载后的页面读取并续传。

const DB_NAME = 'forest-fire';
const DB_VERSION = 1;

let dbPromise = null;

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('ops')) {
        const store = db.createObjectStore('ops', { keyPath: 'opId' });
        store.createIndex('byAlarm', 'alarmKey', { unique: false });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(store, mode) {
  return openDb().then((db) => db.transaction(store, mode).objectStore(store));
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function putOp(op) {
  const store = await tx('ops', 'readwrite');
  await reqToPromise(store.put(op));
  return op;
}

export async function putOps(ops) {
  if (!ops.length) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const t = db.transaction('ops', 'readwrite');
    const store = t.objectStore('ops');
    for (const op of ops) store.put(op);
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}

export async function getAllOps(alarmKey) {
  const store = await tx('ops', 'readonly');
  if (alarmKey) {
    return reqToPromise(store.index('byAlarm').getAll(alarmKey));
  }
  return reqToPromise(store.getAll());
}

export async function markSynced(opIds) {
  if (!opIds.length) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const t = db.transaction('ops', 'readwrite');
    const store = t.objectStore('ops');
    for (const id of opIds) {
      const g = store.get(id);
      g.onsuccess = () => {
        if (g.result) {
          g.result.synced = true;
          store.put(g.result);
        }
      };
    }
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}

// 确认入库后删除已同步算子，使本地待传队列清零。
export async function deleteOps(opIds) {
  if (!opIds.length) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const t = db.transaction('ops', 'readwrite');
    const store = t.objectStore('ops');
    for (const id of opIds) store.delete(id);
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}

export async function getMeta(key) {
  const store = await tx('meta', 'readonly');
  const row = await reqToPromise(store.get(key));
  return row ? row.value : undefined;
}

export async function setMeta(key, value) {
  const store = await tx('meta', 'readwrite');
  await reqToPromise(store.put({ key, value }));
  return value;
}

// 仅供测试：清空两库。
export async function clearAll() {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const t = db.transaction(['ops', 'meta'], 'readwrite');
    t.objectStore('ops').clear();
    t.objectStore('meta').clear();
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}
