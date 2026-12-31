// The web app's worker, when the HOST serves the app (`gateway-server serve` with
// GATEWAY_APP_DIR): the main module of the `app` service.
//
// The app's own worker is apps/client/pages/_worker.ts, embedded UNMODIFIED as the
// module `_worker.js` beside this one and run as it runs on a hosted static
// platform. It derives everything it trusts about its own origin from the
// request URL: the `Origin` a write or a socket must carry, the sign-in's
// callback URL, the host a pod link may not name. On a hosted platform that
// URL is the public one. Here the request arrives from the host's proxy over
// plain HTTP inside the container network, so the URL workerd builds says
// `http://` and whatever `Host` the peer sent.
//
// So this module states the origin instead of inferring it: when APP_ORIGIN is
// bound (the app's public origin, GATEWAY_APP_ORIGIN) the request is handed on
// with its URL moved to that origin, path and query untouched. Method, headers
// and body are the request's own; an upgrade stays an upgrade. Unbound (a local
// run), the request is handed on as it came.
import app from "./_worker.js";

interface AppEnv {
  readonly APP_ORIGIN?: string;
}

export default {
  fetch(request, env) {
    const origin = env.APP_ORIGIN?.trim();
    if (!origin) return app.fetch(request, env);
    const { pathname, search } = new URL(request.url);
    return app.fetch(
      new Request(new URL(pathname + search, origin), request),
      env,
    );
  },
} satisfies ExportedHandler<AppEnv>;
