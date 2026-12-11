import {
  OrchestratorSecrets,
  unwrapValue,
  wrapValue,
} from "../../src/infra/secrets.js";
import { InfraDriver, type SstRunner } from "../../src/infra/driver.js";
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
    const sets: { args: readonly string[]; input?: string | undefined }[] = [];
    const run: SstRunner = async (args, o) => {
      if (args[0] === "secret" && args[1] === "list")
        return {
          code: 0,
          stderr: "",
          stdout: [
            "# app/stage",
            ...Object.entries(store).map(([k, v]) => `${k}=${v}`),
          ].join("\n"),
        };
      if (args[0] === "secret" && args[1] === "set") {
        sets.push({ args, input: o.input });
        store[args[2]!] = o.input ?? "";
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const driver = new InfraDriver({
      cwd: require("node:os").tmpdir(),
      stage: "s",
      env: {},
      run,
    });
    // pretend the providers are installed
    (driver as unknown as { installed: boolean }).installed = true;
    return {
      secrets: new OrchestratorSecrets(driver, "test store"),
      sets,
      store,
    };
  }

  it("round-trips names, multi-line values and values with spaces and equals signs", async () => {
    const { secrets, sets } = make({});
    const key =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nQUJD=\n-----END OPENSSH PRIVATE KEY-----\n";
    await secrets.set("hostSshPrivateKey", key);
    await secrets.set("REDIS_URL", " https://x.example/?a=b ");
    expect(sets[0]!.args[2]).toBe("ShostSshPrivateKey");
    expect(sets[0]!.input).not.toMatch(/\n/);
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
