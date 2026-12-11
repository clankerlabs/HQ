import { describe, it, expect } from "@jest/globals";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HELPER = path.resolve(
  __dirname,
  "../../../../images/bin/factory-git-credential",
);

function run(
  args: string[],
  stdin: string,
  opts: { curl?: string; env?: string } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-cred-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const log = path.join(dir, "curl.log");
  const stdinLog = path.join(dir, "curl.stdin");
  // The fake records its argv AND, when told `--config -`, the config it is
  // handed on stdin: that is where the secret-bearing headers travel.
  fs.writeFileSync(
    path.join(bin, "curl"),
    opts.curl ??
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\ncase " $* " in *" --config - "*) cat > "${stdinLog}" ;; esac\nprintf 'username=x-access-token\\npassword=fake-credential\\n'\n`,
    { mode: 0o755 },
  );
  const envFile = path.join(dir, "broker.env");
  if (opts.env !== undefined) fs.writeFileSync(envFile, opts.env);
  const r = spawnSync("sh", [HELPER, ...args], {
    input: stdin,
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, FACTORY_BROKER_ENV: envFile },
  });
  return {
    code: r.status,
    out: r.stdout,
    err: r.stderr,
    curl: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "",
    stdin: fs.existsSync(stdinLog) ? fs.readFileSync(stdinLog, "utf8") : "",
  };
}

const ENV =
  "FACTORY_BROKER_URL='https://gw.example/broker/git-credential'\nFACTORY_BROKER_REPOS='o/a'\nFACTORY_BROKER_SUBJECT='github:42'\nFACTORY_BROKER_SECRET='s3cret'\n";
const ACCESS =
  "FACTORY_BROKER_ACCESS_ID='acc-id.access'\nFACTORY_BROKER_ACCESS_SECRET='acc-secret-0123'\n";
const REQ = "protocol=https\nhost=github.com\npath=o/a.git\n\n";

describe("factory-git-credential", () => {
  it("is POSIX sh", () => {
    expect(spawnSync("sh", ["-n", HELPER]).status).toBe(0);
  });

  it("asks the broker for the repository git names and prints the answer", () => {
    const r = run(["get"], REQ, { env: ENV });
    expect(r).toMatchObject({
      code: 0,
      out: "username=x-access-token\npassword=fake-credential\n",
    });
    expect(r.stdin).toContain('header = "authorization: Bearer s3cret"');
    expect(r.stdin).toContain('header = "x-factory-subject: github:42"');
    expect(r.stdin).toContain('header = "x-factory-repos: o/a"');
    expect(r.curl).toContain(
      "https://gw.example/broker/git-credential?repo=o/a",
    );
  });

  it("sends the capability's expiry proof beside it when the pod has one, and nothing when it has none or a malformed one", () => {
    const proof = `1900000000.${"ab12".repeat(16)}`;
    const timed = run(["get"], REQ, {
      env: ENV + `FACTORY_BROKER_EXPIRY='${proof}'\n`,
    });
    expect(timed.stdin).toContain(`header = "x-factory-expiry: ${proof}"`);
    expect(timed.curl).not.toContain(proof);
    expect(run(["get"], REQ, { env: ENV }).stdin).not.toContain("expiry");
    const bad = run(["get"], REQ, {
      env: ENV + "FACTORY_BROKER_EXPIRY='1.x\"; header = \"evil: 1'\n",
    });
    expect(bad.stdin).not.toContain("expiry");
    expect(bad.stdin).not.toContain("evil");
  });

  it("never puts a secret on curl's argv: the headers travel on stdin", () => {
    const r = run(["get"], REQ, { env: ENV + ACCESS });
    expect(r.code).toBe(0);
    for (const secret of ["s3cret", "acc-id.access", "acc-secret-0123"])
      expect(r.curl).not.toContain(secret);
    expect(r.curl.split("\n")).toEqual(
      expect.arrayContaining(["--config", "-"]),
    );
  });

  it("sends the Cloudflare Access service token when broker.env carries both halves", () => {
    const r = run(["get"], REQ, { env: ENV + ACCESS });
    expect(r.stdin).toContain('header = "CF-Access-Client-Id: acc-id.access"');
    expect(r.stdin).toContain(
      'header = "CF-Access-Client-Secret: acc-secret-0123"',
    );
    expect(r.stdin).toContain("authorization: Bearer s3cret");
    expect(r.out).toBe("username=x-access-token\npassword=fake-credential\n");
  });

  it("sends no Access header when the token is absent, half-present or malformed", () => {
    for (const env of [
      ENV,
      ENV + "FACTORY_BROKER_ACCESS_ID='acc-id.access'\n",
      ENV + "FACTORY_BROKER_ACCESS_SECRET='acc-secret-0123'\n",
      ENV +
        "FACTORY_BROKER_ACCESS_ID='a\"b'\nFACTORY_BROKER_ACCESS_SECRET='acc-secret-0123'\n",
    ]) {
      const r = run(["get"], REQ, { env });
      expect(r.code).toBe(0);
      expect(r.stdin).not.toMatch(/CF-Access/i);
      expect(r.stdin).toContain("authorization: Bearer s3cret");
    }
  });

  it("sends nothing when the subject is missing or could break out of the curl config", () => {
    for (const env of [
      ENV.replace("github:42", 'github:42"'),
      ENV.replace(
        "FACTORY_BROKER_SUBJECT='github:42'",
        "FACTORY_BROKER_SUBJECT=''",
      ),
    ]) {
      expect(run(["get"], REQ, { env })).toMatchObject({
        code: 0,
        out: "",
        curl: "",
      });
    }
  });

  it("sends nothing when the signed repository list is missing or malformed", () => {
    for (const env of [
      ENV.replace("FACTORY_BROKER_REPOS='o/a'\n", ""),
      ENV.replace(
        "FACTORY_BROKER_REPOS='o/a'",
        "FACTORY_BROKER_REPOS='o/a\"x'",
      ),
      ENV.replace("FACTORY_BROKER_REPOS='o/a'", "FACTORY_BROKER_REPOS=',o/a'"),
    ]) {
      expect(run(["get"], REQ, { env })).toMatchObject({
        code: 0,
        out: "",
        curl: "",
      });
    }
  });

  it("answers only `get`", () => {
    for (const verb of ["store", "erase"]) {
      expect(run([verb], REQ, { env: ENV })).toMatchObject({
        code: 0,
        out: "",
        curl: "",
      });
    }
  });

  it("stays silent, and calls nothing, for another host, a malformed path or no path", () => {
    for (const req of [
      "protocol=https\nhost=gitlab.com\npath=o/a.git\n\n",
      "protocol=https\nhost=github.com\npath=o/a/extra\n\n",
      "protocol=https\nhost=github.com\npath=../etc\n\n",
      "protocol=https\nhost=github.com\npath=o\n\n",
      "protocol=https\nhost=github.com\n\n",
    ]) {
      expect(run(["get"], req, { env: ENV })).toMatchObject({
        code: 0,
        out: "",
        curl: "",
      });
    }
  });

  it("stays silent with no broker file, an incomplete one, or a broker that refuses", () => {
    expect(run(["get"], REQ)).toMatchObject({ code: 0, out: "" });
    expect(
      run(["get"], REQ, { env: "FACTORY_BROKER_URL='x'\n" }),
    ).toMatchObject({ code: 0, out: "", curl: "" });
    const refused = run(["get"], REQ, {
      env: ENV,
      curl: "#!/bin/sh\nexit 22\n",
    });
    expect(refused).toMatchObject({ code: 0, out: "" });
  });
});
