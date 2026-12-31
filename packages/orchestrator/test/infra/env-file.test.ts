import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import {
  dockerEnvLine,
  dotenvLine,
  ENV_OUTPUT,
  parseEnvOutput,
  writeEnvFile,
  writeSecretFile,
} from "../../src/infra/env-file.ts";

describe("the __env output", () => {
  it("is a flat record of strings under environment names", () => {
    assert.equal(ENV_OUTPUT, "__env");
    assert.deepEqual(parseEnvOutput(undefined), {});
    assert.deepEqual(parseEnvOutput({ A_B: "x", _C1: "y" }), {
      A_B: "x",
      _C1: "y",
    });
    assert.throws(() => parseEnvOutput(["a"]), {
      message: /record of strings/,
    });
    assert.throws(() => parseEnvOutput({ lower: "x" }), {
      message: /not an environment/,
    });
    assert.throws(() => parseEnvOutput({ A: 1 }), {
      message: /must be a string/,
    });
  });
});

describe("dotenvLine", () => {
  it("leaves a safe value bare and quotes the rest with the escapes a shell source honours", () => {
    assert.equal(
      dotenvLine("A", "postgres://u:p@h/db"),
      "A=postgres://u:p@h/db",
    );
    assert.equal(dotenvLine("A", "a b"), 'A="a b"');
    assert.equal(dotenvLine("A", 'q"$x`y\\z'), 'A="q\\"\\$x\\`y\\\\z"');
    assert.throws(() => dotenvLine("A", "l1\nl2"), { message: /base64/ });
    assert.equal(dotenvLine("A", ""), "A=");
  });
});

describe("writeEnvFile", () => {
  const dir = () => tempDir("envfile-");

  it("writes mode 0600, one line per variable, and round-trips through a shell source", () => {
    const d = dir();
    const f = path.join(d, ".env");
    writeEnvFile(
      f,
      { A: "plain", B: 'has "quotes" and $dollar and a backtick`' },
      () => {},
    );
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(d), [".env"]);
    const out = execFileSync(
      "bash",
      ["-c", `set -a; . "${f}"; printf '%s' "$B"`],
      {
        encoding: "utf8",
      },
    );
    assert.equal(out, 'has "quotes" and $dollar and a backtick`');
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
    assert.deepEqual(lines, ["::add-mask::longsecretvalue"]);
  });

  it("refuses to overwrite a file another process is writing", () => {
    const d = dir();
    const f = path.join(d, ".env");
    fs.writeFileSync(`${f}.tmp-${process.pid}`, "x");
    assert.throws(() => writeEnvFile(f, { A: "1" }, () => {}), {
      message: /EEXIST/,
    });
  });
});

describe("writeSecretFile", () => {
  it("writes the raw value to a 0600 file, masks it on Actions and prints nothing else", () => {
    const dir = tempDir("secret-file-");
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
    assert.equal(
      fs.readFileSync(file, "utf8"),
      "line-one-secret\nline-two-secret",
    );
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(logs, [
      "::add-mask::line-one-secret",
      "::add-mask::line-two-secret",
    ]);
  });
});

describe("docker env files", () => {
  it("carry the value verbatim, because docker does not unquote, and refuse a newline", () => {
    assert.equal(
      dockerEnvLine("A", "postgres://u:p@h/db?sslmode=require&x=1"),
      "A=postgres://u:p@h/db?sslmode=require&x=1",
    );
    assert.equal(dockerEnvLine("A", 'say "hi" $HOME'), 'A=say "hi" $HOME');
    assert.throws(() => dockerEnvLine("A", "a\nb"), { message: /newline/ });
    const dir = tempDir("docker-env-");
    const file = path.join(dir, "e");
    writeEnvFile(
      file,
      { URL: "postgres://h/db?a=1&b=2" },
      () => undefined,
      "docker",
    );
    assert.equal(
      fs.readFileSync(file, "utf8"),
      "URL=postgres://h/db?a=1&b=2\n",
    );
  });
});
