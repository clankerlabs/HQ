import * as fs from "node:fs";
import * as path from "node:path";
import { REPO_ROOT } from "./helpers/specs.js";

/**
 * The audit behind the sync at sixty pods: every listing the engine reads either
 * names what it wants (so one answer is the whole answer) or pages until the last page. A new
 * listing that does neither fails here and is argued, not left to stop at its first page.
 *
 *  - organisation membership: one lookup per login (`/orgs/<org>/members/<login>`), no listing;
 *  - DNS records: by exact name (`dns_records?name=`), one record or none;
 *  - tailnet devices: the API returns every device in one answer and has no paging;
 *  - the accounts a token opens (`infra/state.ts`), a repository list (`fleet/discover.ts`), a run's jobs (`ci/audit.ts`), the state bucket
 *    (`infra/state-list.ts`) and the bucket a state is carried through (`providers/state/objects.ts`): `per_page` with a loop to the last page.
 *  - a site's deployments (`providers/resources/empty-pages.ts`): each page is deleted and the first one read again,
 *    until only the live deployment is listed.
 */
const SRC = path.join(REPO_ROOT, "packages/orchestrator/src");

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const read = (file: string) => fs.readFileSync(file, "utf8");

describe("every listing is by name or paged to its end", () => {
  const files = sources(SRC);

  it("a DNS record is read by its exact name, never listed", () => {
    const reads = files.flatMap((f) =>
      [...read(f).matchAll(/dns_records\?([a-z_]+)=/g)].map((m) => [f, m[1]]),
    );
    expect(reads.length).toBeGreaterThan(0);
    for (const [f, param] of reads)
      expect([path.relative(SRC, f!), param]).toEqual([
        path.relative(SRC, f!),
        "name",
      ]);
  });

  it("a request for `per_page` sits in a file that goes on to the next page", () => {
    const paged = files.filter((f) => /per_page/.test(read(f)));
    expect(paged.map((f) => path.relative(SRC, f)).sort()).toEqual([
      "ci/audit.ts",
      "fleet/discover.ts",
      "fleet/team-membership.ts",
      "infra/state-list.ts",
      "infra/state.ts",
      "providers/resources/empty-pages.ts",
      "providers/state/objects.ts",
    ]);
    for (const f of paged)
      expect(read(f)).toMatch(/page|cursor|continuation|marker|offset/i);
  });

  it("organisation membership is a lookup of one login, not a list of the organisation", () => {
    // A TEAM's members are listed (`/orgs/<org>/teams/<slug>/members`, paged to its end, by
    // `fleet/team-membership.ts`): placement by team needs the whole team and its people are not
    // known beforehand. The organisation's own list (`/orgs/<org>/members`) stays banned.
    for (const f of files)
      expect(read(f)).not.toMatch(/\/orgs\/[^`/]*\/members\?/);
  });
});
