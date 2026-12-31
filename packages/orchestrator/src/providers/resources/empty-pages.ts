import type { FetchLike } from "../ingress/cloudflare-tunnel.ts";

/**
 * Delete a Pages project's deployments, all but the live one (Cloudflare keeps that until the
 * project goes): a project with many deployments cannot be deleted. Called from one place, a stage's
 * removal (`infra/remove.ts`).
 */
export interface EmptyPagesArgs {
  accountId: string;
  project: string;
  /** Sent as the bearer, never put in a message. */
  token: string;
  fetch: FetchLike;
  log?: (line: string) => void;
}

/** The most Cloudflare lists on one page. */
const PAGE = 25;

export async function emptyPagesProject(a: EmptyPagesArgs): Promise<void> {
  const log = a.log ?? (() => {});
  const base = `https://api.cloudflare.com/client/v4/accounts/${a.accountId}/pages/projects/${a.project}`;
  const call = (url: string, method: string) =>
    a.fetch(url, { method, headers: { authorization: `Bearer ${a.token}` } });
  const project = await call(base, "GET");
  if (project.status === 404) return;
  if (project.status === 401 || project.status === 403) {
    log(
      `warning: the state token may not read the site ${a.project}, so its old deployments are not cleared first`,
    );
    return;
  }
  const read = async (res: Awaited<ReturnType<FetchLike>>, what: string) => {
    if (!res.ok)
      throw new Error(
        `${what} of the site ${a.project} failed (HTTP ${res.status})`,
      );
    return JSON.parse(await res.text()) as { result?: unknown };
  };
  const live = (
    (await read(project, "reading")).result as
      | { canonical_deployment?: { id?: string } | null }
      | undefined
  )?.canonical_deployment?.id;
  let cleared = 0;
  for (;;) {
    const page = await read(
      await call(`${base}/deployments?per_page=${PAGE}`, "GET"),
      "listing the deployments",
    );
    const old = ((page.result ?? []) as { id: string }[]).filter(
      (d) => d.id !== live,
    );
    if (old.length === 0) break;
    for (const d of old)
      await read(
        await call(`${base}/deployments/${d.id}?force=true`, "DELETE"),
        "deleting a deployment",
      );
    cleared += old.length;
  }
  if (cleared)
    log(`cleared ${cleared} old deployment(s) of the site ${a.project}`);
}
