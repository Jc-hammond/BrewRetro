/*
 * Guarded localStorage. Storage can be missing, blocked (private mode,
 * sandboxed frames) or full; every access goes through here and simply
 * reports failure, so the player keeps working without it.
 */

/** @returns {string|null} the stored value, or null when absent or unreadable */
export function readStored(key) {
  try {
    return localStorage.getItem(key);
  } catch (_) {
    return null;
  }
}

/** @returns {boolean} whether the value was stored */
export function writeStored(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (_) {
    return false;
  }
}
