// The Worker of %%name%%: one plain ES module, uploaded as it is (there is no
// build step; point `module` in orchestrator.config.ts at your own bundle
// when you add one). Its bindings are declared in that file:
//   APP_ENV      the stage's name, as text
//   SESSION_KEY  a secret, stored by `orchestrator infra secrets ensure`
export default {
  async fetch(request, env) {
    if (!env.SESSION_KEY)
      return new Response("not configured", { status: 500 });
    const { pathname } = new URL(request.url);
    if (pathname === "/health")
      return Response.json({ ok: true, stage: env.APP_ENV });
    return new Response(`%%name%% (${env.APP_ENV})\n`);
  },
};
