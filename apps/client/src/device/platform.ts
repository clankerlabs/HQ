// src/device/platform.ts -- the app's one injected host primitive: storage.  The app
// is web-only, so it is localStorage (what a person picked by hand, never a
// credential: the session is the Pages worker's HttpOnly cookie).

/** What the app keeps by hand: a value per key, never a credential. */
interface PlatformStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

/** The host primitives the app is given. */
interface Platform {
  readonly storage: PlatformStorage;
}

const storage: PlatformStorage = {
  async get(key) {
    try {
      return globalThis.localStorage
        ? globalThis.localStorage.getItem(key)
        : null;
    } catch {
      return null;
    }
  },
  async set(key, value) {
    try {
      if (globalThis.localStorage) globalThis.localStorage.setItem(key, value);
    } catch {
      /* private mode */
    }
  },
  async remove(key) {
    try {
      if (globalThis.localStorage) globalThis.localStorage.removeItem(key);
    } catch {
      /* ditto */
    }
  },
};

function install(): Platform {
  return { storage };
}

export { install };
