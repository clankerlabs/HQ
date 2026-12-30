import {
  OrchestratorSecrets,
  unwrapValue,
  wrapValue,
} from "../../src/infra/secrets.js";
import { InfraDriver } from "../../src/infra/driver.js";
import { fakeInfra, memorySecrets } from "../helpers/fake-infra.js";
import { MissingSecretsError } from "../../src/providers/secrets/types.js";

describe("single-line secret values", () => {
  it("stores a multi-line value wrapped and everything else as it is", () => {
    const pem = "-----BEGIN KEY-----\nAAAA\n-----END KEY-----\n";
    expect(wrapValue(pem)).toMatch(/^b64:/);
    expect(wrapValue(pem)).not.toMatch(/[\r\n]/);
    expect(unwrapValue(wrapValue(pem))).toBe(pem);
    expect(wrapValue("plain=value with spaces ")).toBe(
      "plain=value with spaces ",
    );
    // a value that merely starts like the wrapper is wrapped, so it survives a read
    expect(unwrapValue(wrapValue("b64:not-really"))).toBe("b64:not-really");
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
    expect(stored().ShostSshPrivateKey).toMatch(/^b64:/);
    expect(await secrets.resolve(["hostSshPrivateKey", "REDIS_URL"])).toEqual({
      hostSshPrivateKey: key,
      REDIS_URL: " https://x.example/?a=b ",
    });
    expect(await secrets.list()).toEqual(["REDIS_URL", "hostSshPrivateKey"]);
  });

  it("names every missing secret at once and ignores stored names it did not write", async () => {
    const { secrets } = make({ DemoToken: "x", ShetznerToken: "tok" });
    expect(await secrets.resolve(["hetznerToken"])).toEqual({
      hetznerToken: "tok",
    });
    const err = await secrets
      .resolve(["nope", "alsoNope", "hetznerToken"])
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(MissingSecretsError);
    expect((err as MissingSecretsError).missing).toEqual(["alsoNope", "nope"]);
    expect(await secrets.list()).toEqual(["hetznerToken"]);
  });
});
