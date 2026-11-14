/*
 * Battery saves (cartridge RAM), keyed by the ROM's sha256: the only code
 * that touches IndexedDB. IndexedDB first, base64 in localStorage as the
 * fallback. Every failure (private mode, blocked storage, quota) is
 * swallowed: saves are best effort, play never breaks.
 */
import { readStored, writeStored } from './storage.js';

// Stored format: changing these names or the { data, savedAt } record loses existing saves.
const DB_NAME = 'chromatic-hub-player';
const STORE = 'saves';
const LS_PREFIX = 'chromatic-hub-save:';
const BASE64_CHUNK = 0x8000;   // bytes per String.fromCharCode call, well under argument limits

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      if (!('indexedDB' in window) || !window.indexedDB) return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        try { req.result.createObjectStore(STORE); } catch (_) { /* already there */ }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
  return dbPromise;
}

function lsGet(key) {
  const s = readStored(LS_PREFIX + key);
  if (!s) return null;
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch (_) {
    return null;
  }
}

function lsSet(key, bytes) {
  let s = '';
  try {
    for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + BASE64_CHUNK));
    }
    s = btoa(s);
  } catch (_) {
    return false;
  }
  return writeStored(LS_PREFIX + key, s);
}

/** @returns {Promise<Uint8Array|null>} */
export async function loadSave(key) {
  if (!key) return null;
  const db = await openDb();
  if (db) {
    try {
      const value = await new Promise((resolve, reject) => {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      if (value && value.data) return new Uint8Array(value.data);
    } catch (_) { /* fall through */ }
  }
  return lsGet(key);
}

/** @returns {Promise<boolean>} */
export async function storeSave(key, bytes) {
  if (!key || !bytes) return false;
  const db = await openDb();
  if (db) {
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put({ data: bytes.buffer.slice(0), savedAt: Date.now() }, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
      return true;
    } catch (_) { /* fall through */ }
  }
  return lsSet(key, bytes);
}
