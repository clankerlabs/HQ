// The engine's report of a fleet (`fleet list --json`), whole, from the fields a test cares about.
import path from "node:path";
import { standIn } from "@clankerlabs/common/testing";
import type { Fleet } from "../src/fleet/fleet.ts";

export const repository = (fields: {
  name: string;
  [field: string]: unknown;
}) => ({
  slug: `acme/${fields.name}`,
  url: `https://github.com/acme/${fields.name}`,
  ref: "main",
  kind: "container",
  path: `../${fields.name}`,
  dir: `/absent/${fields.name}`,
  hq: false,
  present: true,
  rules: ["AGENTS.md"],
  agent: null,
  env: null,
  ...fields,
});

/** `root`: the HQ's `.hq` folder. */
export const fleet = ({
  root,
  repos = [],
  ...fields
}: {
  root: string;
  repos?: Parameters<typeof repository>[0][];
  [field: string]: unknown;
}): Fleet =>
  standIn({
    version: 1,
    hq: { repository: "acme/hq", entry: "acme/hq", root },
    layout: {
      root: path.dirname(path.dirname(root)),
      rootValue: "..",
      source: "default",
      readable: [],
    },
    agents: null,
    team: { orgs: [], users: [] },
    discover: 0,
    repos: repos.map(repository),
    ...fields,
  });

/** What the sandbox script keeps of its last run (`<state>/last.json`). */
export const runRecord = (fields: object) => ({
  version: 1,
  status: "ok",
  script: "",
  pid: 1,
  error: "",
  started: "2026-01-02T03:03:53Z",
  updated: "2026-01-02T03:04:05Z",
  seconds: 12,
  steps: {},
  log: "/state/runs/a.log",
  repos: [],
  warnings: [],
  ...fields,
});
