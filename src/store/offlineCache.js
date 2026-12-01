/**
 * IndexedDB offline & edge persistence cache for ISRO DMSP Disaster Assessment System.
 * Enables seamless operation on airgapped or intermittent-connectivity embedded hardware.
 */

const DB_NAME = 'isro_dms_edge_cache_v1';
const DB_VERSION = 1;
const STORES = {
  MISSIONS: 'missions',
  DETECTIONS: 'detections',
  REPORTS: 'reports',
  PREFERENCES: 'preferences'
};

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable in current environment'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      Object.values(STORES).forEach((storeName) => {
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName, { keyPath: 'id' });
        }
      });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function cachePut(storeName, record) {
  try {
    const db = await openDatabase();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      store.put({ ...record, cachedAt: new Date().toISOString() });
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    return false;
  }
}

export async function cacheGet(storeName, id) {
  try {
    const db = await openDatabase();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.get(id);
      req.onsuccess = () => {
        db.close();
        resolve(req.result || null);
      };
      req.onerror = () => {
        db.close();
        reject(req.error);
      };
    });
  } catch {
    return null;
  }
}

export async function cacheClearAll() {
  try {
    const db = await openDatabase();
    await Promise.all(
      Object.values(STORES).map(
        (storeName) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            tx.objectStore(storeName).clear();
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error);
          })
      )
    );
    db.close();
    return true;
  } catch {
    return false;
  }
}

export { STORES };
