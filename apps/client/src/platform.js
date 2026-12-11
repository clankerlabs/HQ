// src/platform.js -- the app's one injected host primitive: storage.  The app
// is web-only, so it is localStorage (what a person picked by hand, never a
// credential: the session is the Pages worker's HttpOnly cookie).

const storage = {
  async get(key) {
    try { return globalThis.localStorage ? globalThis.localStorage.getItem(key) : null; } catch (e) { return null; }
  },
  async set(key, value) {
    try { if (globalThis.localStorage) globalThis.localStorage.setItem(key, value); } catch (e) { /* private mode */ }
  },
  async remove(key) {
    try { if (globalThis.localStorage) globalThis.localStorage.removeItem(key); } catch (e) { /* ditto */ }
  },
};

function install() {
  return { storage };
}

export { install,  };
