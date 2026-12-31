import { readFileSync } from "node:fs";
import { parseFleetText } from "../src/fleet/read.ts";
import { isWorkspaceEntry, normaliseRepoUrl } from "../src/schema/fleet.ts";

/**
 * The pod workflow's `entry` check:
 *
 *   node scripts/check-fleet-entry.ts <fleet file> <entry>
 *
 * `entry` is free text in the workflow (a fleet has as many repositories as its
 * owner lists, so the workflow can never carry the list); this reads the fleet
 * file offline -- no GitHub call, no credential -- and exits 1 with a
 * `::error::` that names every dev container the fleet offers when the text is
 * not one of them. An empty text or `current` is no entry and always passes.
 */
function main(): void {
  const [fleetPath, entry] = process.argv.slice(2);
  if (!fleetPath) {
    process.stderr.write("::error::usage: check-fleet-entry <fleet> <entry>\n");
    process.exit(2);
  }
  if (!entry || entry === "current") return;
  const parsed = parseFleetText(readFileSync(fleetPath, "utf8"), fleetPath);
  if (!parsed.fleet) {
    process.stderr.write(`::error::${parsed.errors.join("; ")}\n`);
    process.exit(1);
  }
  const offered = parsed.fleet.repos
    .filter((r) => r.enabled && !isWorkspaceEntry(r))
    .map((r) => normaliseRepoUrl(r.url)?.slug)
    .filter((slug): slug is string => slug !== undefined);
  const wanted = normaliseRepoUrl(entry)?.slug;
  if (wanted && offered.includes(wanted)) return;
  // A repository a `discover` rule may list cannot be checked offline: the
  // verb itself refuses it when the listing does not hold it.
  const owner = wanted?.split("/")[0]?.toLowerCase();
  if (
    owner &&
    (parsed.fleet.discover ?? []).some(
      (d) => d.org.toLowerCase() === owner && d.autoJoin === "join",
    )
  )
    return;
  process.stderr.write(
    `::error title=unknown entry::\`${entry}\` is not a dev container in ${fleetPath}. Valid entries: current, ${offered.join(", ")}\n`,
  );
  process.exit(1);
}

main();
