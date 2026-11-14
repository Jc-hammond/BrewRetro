// Test-only stand-ins (fake APIs, a stress catalog) live in assets/js/dev/, which tools/package.py
// leaves out of the deploy zip. Pages load them only when served from localhost, and carry on
// as normal when the file is missing.

const IS_LOCALHOST = location.hostname === 'localhost' || location.hostname === '127.0.0.1';

/** Resolves to the dev/ module, or null in production or when it is absent. */
export function importDevModule(name) {
  return IS_LOCALHOST ? import(`./dev/${name}`).catch(() => null) : Promise.resolve(null);
}
