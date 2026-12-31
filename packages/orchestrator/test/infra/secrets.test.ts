import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  OrchestratorSecrets,
  unwrapValue,
  wrapValue,
} from "../../src/infra/secrets.ts";
import { InfraDriver } from "../../src/infra/driver.ts";
import { fakeInfra, memorySecrets } from "../helpers/fake-infra.ts";
import { MissingSecretsError } from "../../src/providers/secrets/types.ts";

describe("single-line secret values", () => {
  it("stores a multi-line value wrapped and everything else as it is", () => {
    const pem = "-----BEGIN KEY-----\nAAAA\n-----END KEY-----\n";
    assert.match(wrapValue(pem), /^b64:/);
    assert.doesNotMatch(wrapValue(pem), /[\r\n]/);
    assert.equal(unwrapValue(wrapValue(pem)), pem);
    assert.equal(
      wrapValue("plain=value with spaces "),
      "plain=value with spaces ",
    );
    // a value that merely starts like the wrapper is wrapped, so it survives a read
    assert.equal(unwrapValue(wrapValue("b64:not-really")), "b64:not-really");
  });
});

describe("OrchestratorSecrets", () => {
  function make(store: Record<string, string>) {
    const values = memorySecrets({ s: store });
    const driver = new InfraDriver({
      app: "app",
      stage: "s",
      cwd: "/nowhere",
      env: {},
      state: {
        engine: async () => ({ url: "file:///nowhere", env: {} }),
        objects: () => {
          throw new Error("not asked");
        },
      },
      io: fakeInfra({ secrets: values }).io,
    });
    return {
      secrets: new OrchestratorSecrets(driver, "test store"),
      stored: () => values.stages.s!,
    };
  }

  it("round-trips names, multi-line values and values with spaces and equals signs", async () => {
    const { secrets, stored } = make({});
    const key =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nQUJD=\n-----END OPENSSH PRIVATE KEY-----\n";
    await secrets.set("hostSshPrivateKey", key);
    await secrets.set("REDIS_URL", " https://x.example/?a=b ");
    assert.match(stored().ShostSshPrivateKey!, /^b64:/);
    assert.deepEqual(
      await secrets.resolve(["hostSshPrivateKey", "REDIS_URL"]),
      {
        hostSshPrivateKey: key,
        REDIS_URL: " https://x.example/?a=b ",
      },
    );
    assert.deepEqual(await secrets.list(), ["REDIS_URL", "hostSshPrivateKey"]);
  });

  it("names every missing secret at once and ignores stored names it did not write", async () => {
    const { secrets } = make({ DemoToken: "x", ShetznerToken: "tok" });
    assert.deepEqual(await secrets.resolve(["hetznerToken"]), {
      hetznerToken: "tok",
    });
    const err = await secrets
      .resolve(["nope", "alsoNope", "hetznerToken"])
      .then(
        () => null,
        (e: unknown) => e,
      );
    assert.ok(err instanceof MissingSecretsError);
    assert.deepEqual((err as MissingSecretsError).missing, [
      "alsoNope",
      "nope",
    ]);
    assert.deepEqual(await secrets.list(), ["hetznerToken"]);
  });
});
