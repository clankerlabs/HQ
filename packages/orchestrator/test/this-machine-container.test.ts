import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";

import * as yaml from "yaml";
import { parseJsonc } from "../src/devcontainer/jsonc.ts";
import { run } from "../src/cli.ts";
import { hostNetImage } from "../src/replica/replica.ts";
import { HostSpecSchema } from "../src/schema/host.ts";
import { REPO_ROOT } from "./helpers/specs.ts";
import { tempDir } from "@clankerlabs/common/testing";

/**
 * The container a `docker` host on a CI runner provisions
 * (`test/fixtures/this-machine/devcontainer.json`) fits that host before any runner starts: the
 * profile's example, which has no `gateway:` block (no GitHub App on a runner), accepts it, and it
 * runs the base image `host images` builds for that host, so the provision never looks for an image
 * the runner did not build.
 */
const FIXTURE = path.join(
  REPO_ROOT,
  "packages/orchestrator/test/fixtures/this-machine/devcontainer.json",
);
const raw = yaml.parse(
  fs.readFileSync(
    path.join(REPO_ROOT, "examples/.hq/hosts/docker.yml"),
    "utf8",
  ),
) as Record<string, unknown>;
const tmp = tempDir("this-machine-ci-");
const specPath = path.join(tmp, "hosts", "ci.yml");
fs.mkdirSync(path.dirname(specPath), { recursive: true });
fs.writeFileSync(specPath, yaml.stringify({ ...raw, id: "ci" }));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("the container of the CI run on a host that is the runner", () => {
  it("validates against the docker host without a gateway", async () => {
    const out: string[] = [];
    const code = await run(["validate", FIXTURE, "--host", specPath], {
      out: (s) => out.push(s),
      err: (s) => out.push(s),
      env: {},
    });
    assert.equal(code, 0);
    assert.ok(out.join("\n").includes("dev-container OK"), out.join("\n"));
  });

  it("runs the base image the host builds for itself, and clones a public repository", () => {
    const file = parseJsonc(fs.readFileSync(FIXTURE, "utf8")) as {
      image: string;
      customizations: { orchestrator: { repo: { url: string } } };
    };
    assert.equal(file.image, hostNetImage(HostSpecSchema.parse(raw)));
    assert.equal(file.image.startsWith("localhost/"), true);
    assert.match(
      file.customizations.orchestrator.repo.url,
      /^https:\/\/github\.com\//,
    );
  });
});
