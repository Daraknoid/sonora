/**
 * IndexedDB offline storage for Sonora Player.
 * Stores:
 *  - tracks: metadata, coverDataUrl, lyrics, duration, fileName, size, createdAt
 *  - audio: { id, blob } (kept separate so listing metadata is instant & low-memory on iOS)
 *  - playlists: { id, name, source, createdAt, updatedAt, items: [{ id, title, artist, album, trackId }] }
 *  - settings: key/value preferences (shuffle, repeat, lastTrackId, queue)
 */

const DB_NAME = 'sonora_player_db';
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('tracks')) {
        const store = db.createObjectStore('tracks', { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt');
        store.createIndex('artist', 'artist');
      }
      if (!db.objectStoreNames.contains('audio')) {
        db.createObjectStore('audio', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('playlists')) {
        const pl = db.createObjectStore('playlists', { keyPath: 'id' });
        pl.createIndex('updatedAt', 'updatedAt');
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txPromise(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function generateId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

// ---------- Tracks ----------

export async function saveTrack(trackMeta, audioBlob) {
  const db = await openDB();
  const tx = db.transaction(['tracks', 'audio'], 'readwrite');
  tx.objectStore('tracks').put(trackMeta);
  if (audioBlob) {
    tx.objectStore('audio').put({ id: trackMeta.id, blob: audioBlob });
  }
  await txPromise(tx);
  return trackMeta;
}

export async function updateTrackMeta(trackMeta) {
  const db = await openDB();
  const tx = db.transaction('tracks', 'readwrite');
  tx.objectStore('tracks').put(trackMeta);
  await txPromise(tx);
  return trackMeta;
}

export async function getAllTracks() {
  const db = await openDB();
  const tx = db.transaction('tracks', 'readonly');
  const rows = await reqPromise(tx.objectStore('tracks').getAll());
  return rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function getTrack(id) {
  const db = await openDB();
  const tx = db.transaction('tracks', 'readonly');
  return reqPromise(tx.objectStore('tracks').get(id));
}

export async function getAudioBlob(id) {
  const db = await openDB();
  const tx = db.transaction('audio', 'readonly');
  const rec = await reqPromise(tx.objectStore('audio').get(id));
  return rec ? rec.blob : null;
}

export async function deleteTrack(id) {
  const db = await openDB();
  const tx = db.transaction(['tracks', 'audio'], 'readwrite');
  tx.objectStore('tracks').delete(id);
  tx.objectStore('audio').delete(id);
  await txPromise(tx);
}

// ---------- Playlists ----------

export async function savePlaylist(playlist) {
  const db = await openDB();
  const tx = db.transaction('playlists', 'readwrite');
  tx.objectStore('playlists').put(playlist);
  await txPromise(tx);
  return playlist;
}

export async function getAllPlaylists() {
  const db = await openDB();
  const tx = db.transaction('playlists', 'readonly');
  const rows = await reqPromise(tx.objectStore('playlists').getAll());
  return rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function deletePlaylist(id) {
  const db = await openDB();
  const tx = db.transaction('playlists', 'readwrite');
  tx.objectStore('playlists').delete(id);
  await txPromise(tx);
}

// ---------- Settings ----------

export async function getSetting(key, fallback = null) {
  const db = await openDB();
  const tx = db.transaction('settings', 'readonly');
  const rec = await reqPromise(tx.objectStore('settings').get(key));
  return rec ? rec.value : fallback;
}

export async function setSetting(key, value) {
  const db = await openDB();
  const tx = db.transaction('settings', 'readwrite');
  tx.objectStore('settings').put({ key, value });
  await txPromise(tx);
}

// ---------- Storage Estimate ----------

export async function getStorageInfo() {
  if (navigator.storage && navigator.storage.estimate) {
    try {
      const { usage = 0, quota = 0 } = await navigator.storage.estimate();
      return { usage, quota };
    } catch {
      return null;
    }
  }
  return null;
}

export async function requestPersistentStorage() {
  if (navigator.storage && navigator.storage.persist) {
    try {
      return await navigator.storage.persist();
    } catch {
      return false;
    }
  }
  return false;
}
