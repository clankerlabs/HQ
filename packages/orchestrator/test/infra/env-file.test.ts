import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  dockerEnvLine,
  dotenvLine,
  ENV_OUTPUT,
  parseEnvOutput,
  writeEnvFile,
  writeSecretFile,
} from "../../src/infra/env-file.js";

describe("the __env output", () => {
  it("is a flat record of strings under environment names", () => {
    expect(ENV_OUTPUT).toBe("__env");
    expect(parseEnvOutput(undefined)).toEqual({});
    expect(parseEnvOutput({ A_B: "x", _C1: "y" })).toEqual({
      A_B: "x",
      _C1: "y",
    });
    expect(() => parseEnvOutput(["a"])).toThrow(/record of strings/);
    expect(() => parseEnvOutput({ lower: "x" })).toThrow(/not an environment/);
    expect(() => parseEnvOutput({ A: 1 })).toThrow(/must be a string/);
  });
});

describe("dotenvLine", () => {
  it("leaves a safe value bare and quotes the rest with the escapes a shell source honours", () => {
    expect(dotenvLine("A", "postgres://u:p@h/db")).toBe(
      "A=postgres://u:p@h/db",
    );
    expect(dotenvLine("A", "a b")).toBe('A="a b"');
    expect(dotenvLine("A", 'q"$x`y\\z')).toBe('A="q\\"\\$x\\`y\\\\z"');
    expect(() => dotenvLine("A", "l1\nl2")).toThrow(/base64/);
    expect(dotenvLine("A", "")).toBe("A=");
  });
});

describe("writeEnvFile", () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "envfile-"));

  it("writes mode 0600, one line per variable, and round-trips through a shell source", () => {
    const d = dir();
    const f = path.join(d, ".env");
    writeEnvFile(
      f,
      { A: "plain", B: 'has "quotes" and $dollar and a backtick`' },
      () => {},
    );
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(d)).toEqual([".env"]);
    const { execFileSync } = jest.requireActual("node:child_process");
    const out = execFileSync(
      "bash",
      ["-c", `set -a; . "${f}"; printf '%s' "$B"`],
      {
        encoding: "utf8",
      },
    );
    expect(out).toBe('has "quotes" and $dollar and a backtick`');
  });

  it("masks each long value for the runner on GitHub Actions, never a short one", () => {
    const prev = process.env.GITHUB_ACTIONS;
    process.env.GITHUB_ACTIONS = "true";
    const lines: string[] = [];
    try {
      writeEnvFile(
        path.join(dir(), ".env"),
        { A: "longsecretvalue", B: "short" },
        (l) => lines.push(l),
      );
    } finally {
      if (prev === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = prev;
    }
    expect(lines).toEqual(["::add-mask::longsecretvalue"]);
  });

  it("refuses to overwrite a file another process is writing", () => {
    const d = dir();
    const f = path.join(d, ".env");
    fs.writeFileSync(`${f}.tmp-${process.pid}`, "x");
    expect(() => writeEnvFile(f, { A: "1" }, () => {})).toThrow(/EEXIST/);
  });
});

describe("writeSecretFile", () => {
  it("writes the raw value to a 0600 file, masks it on Actions and prints nothing else", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "secret-file-"));
    const file = path.join(dir, "v");
    const logs: string[] = [];
    const before = process.env.GITHUB_ACTIONS;
    process.env.GITHUB_ACTIONS = "true";
    try {
      writeSecretFile(file, "line-one-secret\nline-two-secret", (l) =>
        logs.push(l),
      );
    } finally {
      if (before === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = before;
    }
    expect(fs.readFileSync(file, "utf8")).toBe(
      "line-one-secret\nline-two-secret",
    );
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(logs).toEqual([
      "::add-mask::line-one-secret",
      "::add-mask::line-two-secret",
    ]);
  });
});

describe("docker env files", () => {
  it("carry the value verbatim, because docker does not unquote, and refuse a newline", () => {
    expect(dockerEnvLine("A", "postgres://u:p@h/db?sslmode=require&x=1")).toBe(
      "A=postgres://u:p@h/db?sslmode=require&x=1",
    );
    expect(dockerEnvLine("A", 'say "hi" $HOME')).toBe('A=say "hi" $HOME');
    expect(() => dockerEnvLine("A", "a\nb")).toThrow(/newline/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docker-env-"));
    const file = path.join(dir, "e");
    writeEnvFile(
      file,
      { URL: "postgres://h/db?a=1&b=2" },
      () => undefined,
      "docker",
    );
    expect(fs.readFileSync(file, "utf8")).toBe("URL=postgres://h/db?a=1&b=2\n");
  });
});
