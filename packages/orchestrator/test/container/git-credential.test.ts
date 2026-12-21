import { describe, it, expect } from "@jest/globals";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const HELPER = path.resolve(
  __dirname,
  "../../../../images/bin/factory-git-credential",
);

function run(
  args: string[],
  stdin: string,
  opts: { curl?: string; socket?: boolean } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-cred-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const log = path.join(dir, "curl.log");
  // The fake records its argv: the helper holds no secret, so there is nothing else to look at.
  fs.writeFileSync(
    path.join(bin, "curl"),
    opts.curl ??
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\nprintf 'username=x-access-token\\npassword=fake-credential\\n'\n`,
    { mode: 0o755 },
  );
  // The pod's broker answers on a unix socket: a real one, so `-S` holds.
  const sock = path.join(dir, "broker.sock");
  const server = opts.socket ? net.createServer().listen(sock) : undefined;
  const r = spawnSync("sh", [HELPER, ...args], {
    input: stdin,
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, FACTORY_BROKER_SOCKET: sock },
  });
  server?.close();
  return {
    code: r.status,
    out: r.stdout,
    err: r.stderr,
    curl: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "",
    sock,
  };
}

const REQ = "protocol=https\nhost=github.com\npath=o/a.git\n\n";

describe("factory-git-credential", () => {
  it("is POSIX sh", () => {
    expect(spawnSync("sh", ["-n", HELPER]).status).toBe(0);
  });

  it("asks the pod's broker, over its socket, for the repository git names, and prints the answer", () => {
    const r = run(["get"], REQ, { socket: true });
    expect(r).toMatchObject({
      code: 0,
      out: "username=x-access-token\npassword=fake-credential\n",
    });
    expect(r.curl.split("\n")).toEqual(
      expect.arrayContaining([
        "--unix-socket",
        r.sock,
        "http://broker/git-credential?repo=o/a",
      ]),
    );
  });

  it("holds no capability: it sends no header and reads no broker file", () => {
    const r = run(["get"], REQ, { socket: true });
    expect(r.curl).not.toMatch(/authorization|--config|x-factory|header/i);
    expect(fs.readFileSync(HELPER, "utf8")).not.toMatch(
      /FACTORY_BROKER_(SECRET|URL|SUBJECT)/,
    );
  });

  it("answers only `get`", () => {
    for (const verb of ["store", "erase"]) {
      expect(run([verb], REQ, { socket: true })).toMatchObject({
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
      expect(run(["get"], req, { socket: true })).toMatchObject({
        code: 0,
        out: "",
        curl: "",
      });
    }
  });

  it("stays silent with no broker socket, or a broker that refuses", () => {
    expect(run(["get"], REQ)).toMatchObject({ code: 0, out: "", curl: "" });
    const refused = run(["get"], REQ, {
      socket: true,
      curl: "#!/bin/sh\nexit 22\n",
    });
    expect(refused).toMatchObject({ code: 0, out: "" });
  });
});

/**
 * A host with no gateway: the pod holds the token the host's platform gave (host spec
 * `git.tokenEnv`) in a 0600 file the entrypoint wrote, and the same helper answers git with it.
 */
describe("factory-git-credential: the host's token (no gateway)", () => {
  // Built at run time, so this file holds no token-shaped literal.
  const TOKEN = ["ghp", "LEAKCANARY0123456789abcdefABCDEF"].join("_");

  function runToken(stdin: string, token: string | null) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-tok-"));
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    const log = path.join(dir, "curl.log");
    // A curl that records being called: the token path never asks anyone.
    fs.writeFileSync(
      path.join(bin, "curl"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\n`,
      { mode: 0o755 },
    );
    const file = path.join(dir, "git-token");
    if (token !== null) fs.writeFileSync(file, token, { mode: 0o600 });
    const r = spawnSync("sh", [HELPER, "get"], {
      input: stdin,
      encoding: "utf8",
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        FACTORY_BROKER_ENV: path.join(dir, "no-broker.env"),
        FACTORY_TOKEN_FILE: file,
      },
    });
    return {
      code: r.status,
      out: r.stdout,
      err: r.stderr,
      curl: fs.existsSync(log),
      file,
      dir,
    };
  }

  it("answers git with the token for a github.com repository, and asks no broker", () => {
    expect(runToken(REQ, `${TOKEN}\n`)).toMatchObject({
      code: 0,
      out: `username=x-access-token\npassword=${TOKEN}\n`,
      err: "",
      curl: false,
    });
  });

  it("answers nothing for another host, a plain-http URL, a malformed path, or a file that is not one token", () => {
    for (const req of [
      "protocol=https\nhost=gitlab.com\npath=o/a.git\n\n",
      "protocol=http\nhost=github.com\npath=o/a.git\n\n",
      "protocol=https\nhost=github.com\npath=../a\n\n",
      "protocol=https\nhost=github.com\n\n",
    ])
      expect(runToken(req, `${TOKEN}\n`)).toMatchObject({ code: 0, out: "" });
    for (const bad of ["", "\n", "two words\n", "tab\there\n"])
      expect(runToken(REQ, bad)).toMatchObject({ code: 0, out: "", err: "" });
    expect(runToken(REQ, null)).toMatchObject({ code: 0, out: "", err: "" });
  });

  it("is what git itself reads: `git credential fill` gets the token through credential.helper", () => {
    const r = runToken(REQ, `${TOKEN}\n`);
    const filled = spawnSync(
      "git",
      [
        "-c",
        `credential.helper=${HELPER}`,
        "-c",
        "credential.useHttpPath=true",
        "credential",
        "fill",
      ],
      {
        input: REQ,
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: r.dir,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          FACTORY_BROKER_ENV: path.join(r.dir, "no-broker.env"),
          FACTORY_TOKEN_FILE: r.file,
        },
      },
    );
    expect(filled.status).toBe(0);
    expect(filled.stdout).toContain("username=x-access-token\n");
    expect(filled.stdout).toContain(`password=${TOKEN}\n`);
  });
});
