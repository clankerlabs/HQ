import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { assertGateRedirect } from "./static-smoke-redirect.ts";

const [kind, base] = process.argv.slice(2);
// `hosted-app`: the app at a name the HOST serves (`gateway.app.serve: host`), from the gateway image of the release it
// runs. Everything `app` asks, but its bundle is that release's and not the one this commit built.
if (!kind || !["site", "app", "hosted-app"].includes(kind) || !base)
  throw Error("Choose site|app|hosted-app and an explicit deployment URL");
const hash = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const request = async (route: string, status: number, mime?: string) => {
  const response = await fetch(new URL(route, base), {
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
    headers: { "cache-control": "no-cache" },
  });
  if (
    response.status !== status ||
    (mime && !response.headers.get("content-type")?.includes(mime))
  )
    throw Error(
      `${base}${route}: HTTP ${response.status}, type ${response.headers.get("content-type")}`,
    );
  return response;
};
let lastError;
for (let attempt = 0; attempt < 6; attempt++) {
  try {
    if (kind === "site") {
      for (const route of ["/", "/docs/", "/privacy/", "/terms/"])
        await request(route, 200, "text/html");
      await request("/assets/site-chrome.js", 200, "javascript");
      await request(
        "/schemas/devcontainer-customizations.v1.json",
        200,
        "application/json",
      );
      const manifest = await (
        await request("/static-route-manifest.json", 200, "application/json")
      ).text();
      if (
        hash(manifest) !==
        hash(await readFile("apps/site/dist/static-route-manifest.json"))
      )
        throw Error("Live manifest differs from the checked artifact");
    } else {
      const login = await (await request("/login", 200, "text/html")).text();
      const built = kind === "app";
      const page = built
        ? await readFile("apps/client/dist/index.html", "utf8")
        : login;
      const entry = page.match(
        /(?:src|href)=["'](\/assets\/[^"']+\.js)["']/,
      )?.[1];
      if (!entry || !login.includes(entry))
        throw Error("App entry does not match the checked artifact");
      const bytes = Buffer.from(
        await (await request(entry, 200, "javascript")).arrayBuffer(),
      );
      if (
        built &&
        hash(bytes) !== hash(await readFile(`apps/client/dist${entry}`))
      )
        throw Error("Live app bundle differs from checked bytes");
      for (const [route, location] of [
        ["/", "/login"],
        ["/c/smoke", "/login?next=%2Fc%2Fsmoke"],
      ] as const) {
        const response = await request(route, 302);
        assertGateRedirect(response.headers.get("location"), location, base);
      }
      await request("/assets/does-not-exist.js", 404);
      await request("/w/smoke", 401, "application/json");
      const hop = await fetch(new URL("/c/smoke", base), {
        redirect: "manual",
        headers: {
          cookie:
            "__Host-cn_session=cbt_smokesmokesmokesmokesmokesmokesmokesmoke",
        },
        signal: AbortSignal.timeout(20000),
      });
      if (hop.status !== 302)
        console.warn(
          `::warning::Gateway session probe returned ${hop.status}; the unauthenticated gate passed`,
        );
    }
    console.log(`Static ${kind} smoke passed: ${base}`);
    lastError = null;
    break;
  } catch (error) {
    lastError = error;
    if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 10000));
  }
}
if (lastError) throw lastError;
