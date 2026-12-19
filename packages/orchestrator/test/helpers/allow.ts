import * as yaml from "yaml";
import { readDevcontainer } from "../../src/devcontainer/read.js";
import type { FleetAllow } from "../../src/schema/allow.js";
import { normaliseRepoUrl } from "../../src/schema/fleet.js";

/**
 * The `allow` grant that exactly covers what a dev-container file asks for: a
 * test that wants a member to RESOLVE (and is not about the grant) hands its
 * entry this, so the boundary under test is the one the test is about. The
 * grant tests themselves (`allow.test.ts`) write theirs by hand.
 */
export function grantFor(text: string): FleetAllow {
  const r = readDevcontainer(text, {
    label: "grantFor",
    hostRef: "./hosts/acme-hel1.yml",
    repo: { url: "https://github.com/acme/grant-for" },
  });
  if (!r.ok) throw new Error(`grantFor: ${r.errors.join("; ")}`);
  const m = r.manifest;
  const allow: FleetAllow = {};
  if (m.env.computed.length) allow.computed = true;
  const secrets = [...m.env.secrets, ...m.env.optionalSecrets];
  if (secrets.length) allow.secrets = secrets;
  const eg = m.egress?.proxy?.secrets ?? [];
  if (eg.length)
    allow.egressSecrets = Object.fromEntries(eg.map((s) => [s.name, s.hosts]));
  const resources = [
    ...m.resources.r2.map((x) => x.name),
    ...m.resources.upstash.map((x) => x.name),
  ];
  if (resources.length) allow.resources = resources;
  if (m.cache?.length) allow.cache = true;
  return allow;
}

/** A fleet file's text with `allow` added to each named entry (a slug or URL), merged over any it has. */
export function withGrants(
  fleetText: string,
  grants: Record<string, FleetAllow>,
): string {
  const doc = yaml.parse(fleetText) as {
    repos?: { url: string; allow?: FleetAllow }[];
  };
  for (const r of doc.repos ?? []) {
    const slug = normaliseRepoUrl(r.url)?.slug;
    const g = slug ? grants[slug] : undefined;
    if (g) r.allow = { ...r.allow, ...g };
  }
  return yaml.stringify(doc);
}
