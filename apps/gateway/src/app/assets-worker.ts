// The `app-assets` service: the web app worker's ASSETS binding when the host serves the app. All of its
// behaviour is assets.ts; this module only binds it to workerd.
import { type HeaderRule, parseHeaders, serveAsset } from "./assets.ts";

interface AssetsEnv {
  /** The read-only `disk` service on the app directory. */
  readonly FILES: Fetcher;
  /** The text of that directory's `_headers`, embedded into the config at start. */
  readonly HEADERS: string;
}

/** Parsed once in each isolate. */
let rules: readonly HeaderRule[] | undefined;

export default {
  fetch(request, { FILES, HEADERS }) {
    rules ??= parseHeaders(HEADERS);
    return serveAsset(request, {
      rules,
      read: (path, method) =>
        FILES.fetch(`http://app-files${path}`, { method }),
    });
  },
} satisfies ExportedHandler<AssetsEnv>;
