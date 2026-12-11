// The `app-assets` service (lib/serve.mjs): the web app worker's ASSETS
// binding when the host serves the app. All of its behaviour is assets.js;
// this module only binds it to workerd: FILES is the read-only `disk` service
// on the app directory, HEADERS the text of that directory's `_headers`,
// embedded into the config at start.
import { parseHeaders, serveAsset } from "./assets.js";

// One parse per isolate.
let rules = null;

export default {
  async fetch(request, env) {
    rules ??= parseHeaders(typeof env.HEADERS === "string" ? env.HEADERS : "");
    return serveAsset(request, {
      rules,
      read: (path, method) => env.FILES.fetch(new Request(`http://app-files${path}`, { method })),
    });
  },
};
