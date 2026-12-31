import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { experimentalHostNotes } from "../src/validate/experimental.ts";
import { EXPERIMENTAL_PROVIDERS } from "../src/schema/experimental.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

/**
 * The experimental list is kept in two places that a reader meets one after the other, both on the stability
 * page (its table of where each part has run, and its list of experimental items), and in the engine's own
 * list (`EXPERIMENTAL_PROVIDERS` and the notes `orchestrator validate` prints). They must say the same thing.
 */
const stability = fs.readFileSync(
  path.join(REPO_ROOT, "docs", "stability.md"),
  "utf8",
);

/** The code spans of a text, each as written between the backticks. */
const spans = (text: string): string[] =>
  [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);

/** Every table row of the stability page that is labelled experimental, and its code spans. */
const experimentalRows = stability
  .split("\n")
  .filter((l) => l.startsWith("|") && /\*\*experimental\*\*/.test(l));
const tableSpans = spans(experimentalRows.join("\n"));

/** The code spans of the stability page's experimental list. */
const listSpans = (() => {
  const from = stability.indexOf("## Experimental");
  const to = stability.indexOf("\n## ", from + 1);
  return spans(stability.slice(from, to));
})();

/** What each experimental item is called in the README table, in the stability list and in the engine. */
const ITEMS: { name: string; tokens: string[] }[] = [
  { name: "several hosts", tokens: ["hosts", "place"] },
  { name: "gateway.remote", tokens: ["gateway.remote"] },
  {
    name: "gateway peers",
    tokens: ["gateway.identity", "gateway.peers", "gateway.boardPeers"],
  },
  { name: "pod.isolated", tokens: ["pod.isolated"] },
  { name: "the S3 state backend", tokens: ["backend: s3"] },
  { name: "aws-secrets-manager", tokens: ["aws-secrets-manager"] },
  { name: "caddy-direct", tokens: ["caddy-direct"] },
  { name: "tailnet", tokens: ["tailnet"] },
  { name: "a machine the engine does not create", tokens: ["existing"] },
  { name: "a machine a program hands over", tokens: ["exec"] },
  { name: "the local transport (this machine)", tokens: ["local"] },
  {
    name: "Podman as the container engine",
    tokens: ["containerEngine: podman"],
  },
  { name: "replicas", tokens: ["replicas", "hq replicator"] },
];

const mentions = (all: string[], tokens: string[]) =>
  tokens.every((t) => all.some((s) => s === t || s.includes(t)));

describe("the experimental list", () => {
  for (const { name, tokens } of ITEMS)
    it(`${name} is in the stability table and in its list`, () => {
      assert.equal(mentions(tableSpans, tokens), true);
      assert.equal(mentions(listSpans, tokens), true);
    });

  it("names the S3 state backend with and without oidc, as `orchestrator validate` does", () => {
    const aws = { backend: "s3", region: "eu-west-1", bucket: "acme-state" };
    const host = (oidc: boolean) =>
      ({
        machine: { provider: "hetzner" },
        runtime: "compose",
        transport: { provider: "ssh" },
        ingress: { provider: "cloudflare-tunnel" },
        access: { provider: "tailscale" },
        secrets: { provider: "orchestrator" },
        state: oidc ? { ...aws, oidc: {} } : aws,
      }) as never;
    assert.ok(
      experimentalHostNotes(host(false))
        .join("\n")
        .includes("state.backend: s3"),
    );
    assert.ok(
      experimentalHostNotes(host(true))
        .join("\n")
        .includes("state.backend: s3"),
    );
    // So neither list may say that only the `oidc` form is experimental.
    assert.doesNotMatch(stability, /backend: s3`,?\s*with `oidc`/);
    assert.doesNotMatch(stability, /state provider with `oidc`/);
  });

  it("holds every provider the engine labels, and every table row has a place on the page", () => {
    for (const [capability, set] of Object.entries(EXPERIMENTAL_PROVIDERS))
      for (const provider of set) {
        assert.ok(tableSpans.includes(provider));
        assert.ok(listSpans.includes(provider));
        assert.ok(capability);
      }
    // A row labelled experimental that the page does not list is a label nobody can check.
    for (const row of experimentalRows) {
      const known = ITEMS.some((i) =>
        i.tokens.every((t) => spans(row).some((s) => s.includes(t))),
      );
      assert.deepEqual({ row, known }, { row, known: true });
    }
  });
});
