import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "@jest/globals";
import * as yaml from "yaml";
import { parseJsonc } from "../src/devcontainer/jsonc.js";
import { run } from "../src/cli.js";
import { hostNetImage } from "../src/replica.js";
import { HostSpecSchema } from "../src/schema/host.js";
import { REPO_ROOT } from "./helpers/specs.js";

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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "this-machine-ci-"));
const specPath = path.join(tmp, "hosts", "ci.yml");
fs.mkdirSync(path.dirname(specPath), { recursive: true });
fs.writeFileSync(specPath, yaml.stringify({ ...raw, id: "ci" }));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("the container of the CI run on a host that is the runner", () => {
  it("validates against the docker host without a gateway", async () => {
    const out: string[] = [];
    const code = await run(["validate", FIXTURE, "--host", specPath], {
      out: (s) => out.push(s),
      err: (s) => out.push(s),
      env: {},
    });
    expect({ code, out: out.join("\n") }).toEqual({
      code: 0,
      out: expect.stringContaining("dev-container OK"),
    });
  });

  it("runs the base image the host builds for itself, and clones a public repository", () => {
    const file = parseJsonc(fs.readFileSync(FIXTURE, "utf8")) as {
      image: string;
      customizations: { orchestrator: { repo: { url: string } } };
    };
    expect(file.image).toBe(hostNetImage(HostSpecSchema.parse(raw)));
    expect(file.image.startsWith("localhost/")).toBe(true);
    expect(file.customizations.orchestrator.repo.url).toMatch(
      /^https:\/\/github\.com\//,
    );
  });
});
