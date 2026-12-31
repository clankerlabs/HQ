// `coordinator mcp --skills`: the HQ's `.hq/.agents/skills`, read-only over MCP (src/mcp/skills.ts, served
// by src/mcp/server.ts). The server runs in process on streams, with a client stub that never signs in: no
// tool is called here, only the skills. What the server writes is checked against the official schemas
// in apps/gateway/test/mcp-conformance.test.ts; this file holds what is served and what is refused.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { standIn, tempDir, type Json } from "@clankerlabs/common/testing";
import { runMcp } from "../src/mcp/server.ts";
import {
  findHq,
  frontmatter,
  hqSkills,
  listSkills,
} from "../src/mcp/skills.ts";

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const checkoutRoot = path.resolve(pkg, "..", "..");
// The engine's own skills: in its source repository its maintainers' skills, in the public copy the
// HQ's default skills (`skills.defaults` of the HQ set), so nothing below names one or counts them.
const OWN = path.join(checkoutRoot, ".agents", "skills");
const HQ_SET = JSON.parse(
  readFileSync(
    path.join(
      checkoutRoot,
      "packages",
      "orchestrator",
      "standards",
      "hq",
      "hq.json",
    ),
    "utf8",
  ),
);
const bin = path.join(pkg, "bin", "coordinator.mjs");
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};
const SUB = "io.modelcontextprotocol/subscriptionId";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A server on streams: `request` sends one request of `2026-07-28` (or, with `{ meta: false }`, of the
// era with a handshake) and resolves with its answer; `lines` is everything written, parsed.
function serve(skills: string | null, { pollMs = 50 } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const logs: string[] = [];
  const lines: Json[] = [];
  const pending = new Map();
  let buf = "";
  output.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      lines.push(msg);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const client = {
    requireAgent: () => new Promise(() => {}),
    heartbeat: async () => ({ ok: true }),
  };
  const done = runMcp({
    client: standIn(client),
    version: "0.0.0",
    input,
    output,
    log: (m) => logs.push(m),
    skills,
    skillsPollMs: pollMs,
  });
  let next = 1;
  return {
    lines,
    logs,
    nextId: () => next,
    request(method: string, params = {}, { meta = true } = {}) {
      const id = next++;
      const p = new Promise<Json>((resolve) => pending.set(id, resolve));
      input.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params: meta ? { ...params, _meta: META } : params,
        }) + "\n",
      );
      return p;
    },
    notify: (method: string, params: { requestId: number }) =>
      input.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"),
    async close() {
      input.end();
      await done;
    },
  };
}

// An HQ of its own, laid out as an adopter's is: a git checkout whose `.hq/` holds the fleet file and the
// skills. Its skills are made here, so the tests hold in any tree: `alpha` has a script and a reference,
// `beta` a binary file, `gamma` only its SKILL.md; `owners.json` lies beside them and is not a skill.
const FIXTURE = {
  alpha: {
    "SKILL.md":
      "---\nname: alpha\ndescription: Run the alpha check.\n---\n\n# Alpha\n\nRun the script of this skill.\n",
    "scripts/run.mjs": "console.log('alpha');\n",
    "references/notes.md": "# Notes\n",
  },
  beta: {
    "SKILL.md": "---\nname: beta\ndescription: Read the beta logo.\n---\n",
    "assets/logo.bin": Buffer.from([0, 159, 146, 150, 255]),
  },
  gamma: {
    "SKILL.md":
      "---\nname: gamma\ndescription: >\n  A folded\n  description.\nlicense: Apache-2.0\n---\n",
  },
};
const FIXTURE_NAMES = Object.keys(FIXTURE).sort();
function checkout() {
  const dir = tempDir("mcp-skills-");
  mkdirSync(path.join(dir, ".git"));
  const skills = path.join(dir, ".hq", ".agents", "skills");
  for (const [name, files] of Object.entries(FIXTURE))
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(skills, name, rel)), {
        recursive: true,
      });
      writeFileSync(path.join(skills, name, rel), body);
    }
  writeFileSync(path.join(dir, ".hq", "factory.yml"), "version: 1\n");
  writeFileSync(path.join(skills, "owners.json"), "{}\n");
  return { dir, skills };
}
const sha = (bytes: NonSharedBuffer) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

// Every skill of `result` against the folder it was read from: each plain file once, with the digest
// and size of its bytes, and the name and description its SKILL.md gives.
function assertManifests(
  skills: {
    frontmatter: { name: string; description: unknown };
    uri: unknown;
    resources: { uri: string; digest: unknown; size: unknown }[];
  }[],
  dir: string,
) {
  for (const skill of skills) {
    const name = skill.frontmatter.name;
    assert.equal(skill.uri, `skill://hq/${name}/SKILL.md`);
    const files: string[] = [];
    const walk = (rel: string) => {
      for (const e of readdirSync(path.join(dir, name, rel), {
        withFileTypes: true,
      }))
        if (e.isDirectory()) walk(path.posix.join(rel, e.name));
        else files.push(path.posix.join(rel, e.name));
    };
    walk("");
    assert.deepEqual(
      skill.resources.map((r: Json) => r.uri).sort(),
      files.map((f) => `skill://hq/${name}/${f}`).sort(),
    );
    for (const r of skill.resources) {
      const bytes = readFileSync(
        path.join(dir, name, r.uri.slice(`skill://hq/${name}/`.length)),
      );
      assert.deepEqual([r.digest, r.size], [sha(bytes), bytes.length], r.uri);
    }
    assert.match(
      readFileSync(path.join(dir, name, "SKILL.md"), "utf8"),
      new RegExp(`^---\\r?\\nname: ${name}\\r?\\n`),
      name,
    );
    assert.equal(typeof skill.frontmatter.description, "string", name);
  }
}

test("skills/list names every skill folder it is given, each with a complete manifest: the engine's own, the HQ's defaults among them", async () => {
  const s = serve(OWN);
  try {
    const names = readdirSync(OWN, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    const { result } = await s.request("skills/list");
    assert.deepEqual(
      result.skills.map((k: Json) => k.frontmatter.name),
      names,
    );
    for (const d of HQ_SET.skills.defaults)
      assert.ok(names.includes(d), `the default skill ${d} is served`);
    assertManifests(result.skills, OWN);
    // Each SKILL.md reads back as its file.
    for (const name of names) {
      const uri = `skill://hq/${name}/SKILL.md`;
      const read = await s.request("resources/read", { uri });
      assert.deepEqual(read.result.contents, [
        {
          uri,
          mimeType: "text/markdown",
          text: readFileSync(path.join(OWN, name, "SKILL.md"), "utf8"),
        },
      ]);
    }
    assert.deepEqual(
      s.logs.filter((l) => l.startsWith("skill not served")),
      [],
    );
  } finally {
    await s.close();
  }
});

test("an HQ's skills: each file read back as it is, a script as text, a binary as base64, the frontmatter as written", async () => {
  const { dir, skills } = checkout();
  const s = serve(skills);
  try {
    const { result } = await s.request("skills/list");
    assert.deepEqual(
      result.skills.map((k: Json) => k.frontmatter.name),
      FIXTURE_NAMES,
    );
    assertManifests(result.skills, skills);
    const read = async (uri: string) =>
      (await s.request("resources/read", { uri })).result.contents;
    assert.deepEqual(await read("skill://hq/alpha/scripts/run.mjs"), [
      {
        uri: "skill://hq/alpha/scripts/run.mjs",
        mimeType: "text/javascript",
        text: FIXTURE.alpha["scripts/run.mjs"],
      },
    ]);
    assert.deepEqual(await read("skill://hq/beta/assets/logo.bin"), [
      {
        uri: "skill://hq/beta/assets/logo.bin",
        mimeType: "application/octet-stream",
        blob: FIXTURE.beta["assets/logo.bin"].toString("base64"),
      },
    ]);
    assert.deepEqual(
      (await s.request("skills/get", { uri: "skill://hq/gamma/SKILL.md" }))
        .result.skill.frontmatter,
      {
        name: "gamma",
        description: "A folded description.\n",
        license: "Apache-2.0",
      },
    );
    const all = (await s.request("resources/list")).result.resources.map(
      (r: Json) => r.uri,
    );
    assert.deepEqual(
      all,
      result.skills.flatMap((k: Json) => k.resources.map((r: Json) => r.uri)),
    );
    assert.deepEqual(
      s.logs.filter((l) => l.startsWith("skill not served")),
      [],
    );
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a path outside .agents/skills is refused, however it is written", async () => {
  const { dir, skills } = checkout();
  writeFileSync(path.join(dir, "secret.txt"), "not a skill\n");
  writeFileSync(
    path.join(dir, ".hq", ".agents", "other.md"),
    "beside the skills\n",
  );
  const s = serve(skills);
  try {
    for (const uri of [
      "skill://hq/../../secret.txt",
      "skill://hq/alpha/../../../secret.txt",
      "skill://hq/../other.md",
      "skill://hq/../../factory.yml",
      "skill://hq/alpha/../../../factory.yml",
      "skill://hq/%2e%2e/%2e%2e/secret.txt",
      "skill://hq/alpha/..%2f..%2f..%2fsecret.txt",
      "skill://hq/alpha/./SKILL.md",
      "skill://hq/alpha//SKILL.md",
      "skill://hq/alpha\\..\\..\\secret.txt",
      "skill://hq/owners.json",
      "skill://hq/alpha",
      "skill://hq/",
      `skill://hq/${path.join(dir, "secret.txt")}`,
      `file://${path.join(dir, "secret.txt")}`,
      "skill://elsewhere/verify/SKILL.md",
    ]) {
      const r = await s.request("resources/read", { uri });
      assert.equal(r.error?.code, -32602, uri);
      assert.doesNotMatch(
        JSON.stringify(r),
        /not a skill|beside the skills|version: 1/,
      );
    }
    assert.equal(
      (await s.request("resources/read", {})).error.code,
      -32602,
      "no uri",
    );
    assert.equal(
      (await s.request("skills/get", { uri: "skill://hq/../../secret.txt" }))
        .error.code,
      -32602,
    );
    assert.equal(
      (
        await s.request("skills/get", {
          uri: "skill://hq/alpha/scripts/run.mjs",
        })
      ).error.code,
      -32602,
      "a file that is not a SKILL.md",
    );
    assert.equal(
      (await s.request("skills/get", { uri: "skill://hq/alpha/SKILL.md" }))
        .result.skill.frontmatter.name,
      "alpha",
    );
    // Nothing outside the folder is in any list.
    const all = (await s.request("resources/list")).result.resources.map(
      (r: Json) => r.uri,
    );
    assert.ok(
      all.every((u: string) =>
        /^skill:\/\/hq\/[a-z0-9-]+\/[A-Za-z0-9._/-]+$/.test(u),
      ),
      all.join(" "),
    );
    assert.ok(!all.some((u: string) => u.includes("owners.json")));
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no symlink is followed: a linked skill, a link inside a skill, a linked .agents/skills", async () => {
  const { dir, skills } = checkout();
  const outside = tempDir("mcp-outside-");
  mkdirSync(path.join(outside, "stolen"));
  writeFileSync(
    path.join(outside, "stolen", "SKILL.md"),
    "---\nname: stolen\ndescription: from outside\n---\n",
  );
  writeFileSync(path.join(outside, "secret.txt"), "outside the checkout\n");
  symlinkSync(path.join(outside, "stolen"), path.join(skills, "stolen"));
  symlinkSync(
    path.join(outside, "secret.txt"),
    path.join(skills, "alpha", "secret.txt"),
  );
  mkdirSync(path.join(skills, "beta", "references"));
  symlinkSync(outside, path.join(skills, "beta", "references", "all"));
  const s = serve(skills);
  try {
    const names = (await s.request("skills/list")).result.skills.map(
      (k: Json) => k.frontmatter.name,
    );
    assert.ok(!names.includes("stolen"), "a linked skill folder");
    assert.ok(
      !names.includes("alpha"),
      "a skill with a linked file is left out whole: its manifest would not be complete",
    );
    assert.ok(!names.includes("beta"), "a skill with a linked folder");
    assert.deepEqual(names, ["gamma"]);
    assert.ok(
      s.logs.some((l) => /stolen: the folder is a symbolic link/.test(l)),
      s.logs.join("\n"),
    );
    assert.ok(
      s.logs.some((l) => /alpha: secret\.txt is a symbolic link/.test(l)),
      s.logs.join("\n"),
    );
    for (const uri of [
      "skill://hq/stolen/SKILL.md",
      "skill://hq/alpha/secret.txt",
      "skill://hq/alpha/SKILL.md",
      "skill://hq/beta/references/all/secret.txt",
    ]) {
      const r = await s.request("resources/read", { uri });
      assert.equal(r.error?.code, -32602, uri);
      assert.doesNotMatch(
        JSON.stringify(r),
        /outside the checkout|from outside/,
      );
    }
    assert.equal(
      (await s.request("skills/get", { uri: "skill://hq/stolen/SKILL.md" }))
        .error.code,
      -32602,
    );
  } finally {
    await s.close();
  }
  // A linked .agents/skills, or a linked .agents, serves nothing, and the command refuses to start on it.
  const linked = [];
  for (const which of ["skills", "agents"]) {
    const top = tempDir("mcp-linked-");
    linked.push(top);
    mkdirSync(path.join(top, ".git"));
    mkdirSync(path.join(top, ".hq", ".agents"), { recursive: true });
    writeFileSync(path.join(top, ".hq", "factory.yml"), "version: 1\n");
    if (which === "skills")
      symlinkSync(skills, path.join(top, ".hq", ".agents", "skills"));
    else {
      rmSync(path.join(top, ".hq", ".agents"), { recursive: true });
      symlinkSync(path.dirname(skills), path.join(top, ".hq", ".agents"));
    }
    assert.deepEqual(
      listSkills(path.join(top, ".hq", ".agents", "skills")).skills,
      [],
      which,
    );
    const r = spawnSync(process.execPath, [bin, "mcp", "--skills"], {
      cwd: top,
      encoding: "utf8",
      input: "",
      env: {
        ...process.env,
        FACTORY_ROOT: "",
        GATEWAY_SERVER: "http://127.0.0.1:1",
      },
    });
    assert.equal(r.status, 1, which);
    assert.match(
      r.stderr,
      which === "skills"
        ? /--skills: the HQ at .*: .*\.hq\/\.agents\/skills is a symbolic link: none is followed/
        : /--skills: the HQ at .*: .*\.hq\/\.agents is a symbolic link: none is followed/,
      which,
    );
  }
  for (const d of [dir, outside, ...linked])
    rmSync(d, { recursive: true, force: true });
});

test("a client that listens is sent list_changed when a skill changes, then skills/list says what", async () => {
  const { dir, skills } = checkout();
  const s = serve(skills, { pollMs: 50 });
  try {
    const held = s.nextId();
    const open = s.request("subscriptions/listen", {
      notifications: { resourcesListChanged: true, toolsListChanged: true },
    });
    const on = (method: string, id = held) =>
      s.lines.filter(
        (m: Json) => m.method === method && m.params?._meta?.[SUB] === id,
      );
    while (on("notifications/subscriptions/acknowledged").length === 0)
      await sleep(10);
    assert.deepEqual(
      on("notifications/subscriptions/acknowledged")[0].params.notifications,
      { resourcesListChanged: true },
      "the tool list never changes, so only the resources' is honoured",
    );
    await sleep(200);
    assert.equal(
      on("notifications/resources/list_changed").length,
      0,
      "quiet while nothing changes",
    );

    // A new skill.
    mkdirSync(path.join(skills, "review-notes"));
    writeFileSync(
      path.join(skills, "review-notes", "SKILL.md"),
      "---\nname: review-notes\ndescription: Write up a review.\n---\n",
    );
    while (on("notifications/resources/list_changed").length < 1)
      await sleep(10);
    assert.ok(
      (await s.request("skills/list")).result.skills.some(
        (k: Json) => k.frontmatter.name === "review-notes",
      ),
    );
    // A file changed in place.
    writeFileSync(
      path.join(skills, "review-notes", "SKILL.md"),
      "---\nname: review-notes\ndescription: Write up a review, shorter.\n---\n",
    );
    while (on("notifications/resources/list_changed").length < 2)
      await sleep(10);
    assert.equal(
      (
        await s.request("skills/get", {
          uri: "skill://hq/review-notes/SKILL.md",
        })
      ).result.skill.frontmatter.description,
      "Write up a review, shorter.",
    );
    // A skill removed.
    rmSync(path.join(skills, "review-notes"), { recursive: true });
    while (on("notifications/resources/list_changed").length < 3)
      await sleep(10);
    assert.equal(
      (
        await s.request("skills/get", {
          uri: "skill://hq/review-notes/SKILL.md",
        })
      ).error.code,
      -32602,
    );

    // Cancelled: nothing more on that stream, and no answer for it.
    s.notify("notifications/cancelled", { requestId: held });
    await sleep(100);
    writeFileSync(
      path.join(skills, "gamma", "SKILL.md"),
      "---\nname: gamma\ndescription: Changed after the cancel.\n---\n",
    );
    await sleep(300);
    assert.equal(on("notifications/resources/list_changed").length, 3);
    assert.equal(s.lines.filter((m: Json) => m.id === held).length, 0);
    // A subscription that does not ask for list changes is told none.
    const quiet = s.nextId();
    s.request("subscriptions/listen", {
      notifications: { toolsListChanged: true },
    });
    while (on("notifications/subscriptions/acknowledged", quiet).length === 0)
      await sleep(10);
    assert.deepEqual(
      on("notifications/subscriptions/acknowledged", quiet)[0].params
        .notifications,
      {},
    );
    writeFileSync(
      path.join(skills, "gamma", "SKILL.md"),
      "---\nname: gamma\ndescription: Changed once more.\n---\n",
    );
    await sleep(300);
    assert.equal(on("notifications/resources/list_changed", quiet).length, 0);
    void open;
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only a client of 2026-07-28 is served the skills; without --skills nothing changes", async () => {
  const { dir, skills } = checkout();
  const s = serve(skills);
  const plain = serve(null);
  try {
    const init = await s.request(
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
      { meta: false },
    );
    assert.deepEqual(init.result.capabilities, {
      tools: { listChanged: false },
    });
    assert.doesNotMatch(init.result.instructions, /skill:/);
    for (const m of ["skills/list", "resources/list", "resources/read"])
      assert.equal(
        (
          await s.request(
            m,
            { uri: "skill://hq/alpha/SKILL.md" },
            { meta: false },
          )
        ).error.code,
        -32601,
        m,
      );

    const found = (await plain.request("server/discover")).result;
    assert.deepEqual(found.capabilities, { tools: { listChanged: false } });
    assert.doesNotMatch(found.instructions, /skill:/);
    for (const m of [
      "skills/list",
      "skills/get",
      "resources/list",
      "resources/read",
    ])
      assert.equal(
        (await plain.request(m, { uri: "skill://hq/alpha/SKILL.md" })).error
          .code,
        -32601,
        m,
      );
    const held = plain.nextId();
    plain.request("subscriptions/listen", {
      notifications: { resourcesListChanged: true },
    });
    while (!plain.lines.some((m: Json) => m.params?._meta?.[SUB] === held))
      await sleep(10);
    assert.deepEqual(
      plain.lines.find((m: Json) => m.params?._meta?.[SUB] === held).params
        .notifications,
      {},
    );
  } finally {
    await s.close();
    await plain.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a folder that is not a skill is left out, with the reason in the log", async () => {
  const { dir, skills } = checkout();
  const add = (name: string, text: string | null) => {
    mkdirSync(path.join(skills, name), { recursive: true });
    if (text !== null) writeFileSync(path.join(skills, name, "SKILL.md"), text);
  };
  add("misnamed", "---\nname: other\ndescription: d\n---\n");
  add("no-description", "---\nname: no-description\n---\n");
  add("no-file", null);
  add("Upper", "---\nname: Upper\ndescription: d\n---\n");
  add("bad-yaml", "---\nname: bad-yaml\ndescription: a: b\n---\n");
  add("odd-file", "---\nname: odd-file\ndescription: d\n---\n");
  writeFileSync(path.join(skills, "odd-file", "has space.md"), "x");
  const s = serve(skills);
  try {
    const names = (await s.request("skills/list")).result.skills.map(
      (k: Json) => k.frontmatter.name,
    );
    assert.deepEqual(names, FIXTURE_NAMES);
    for (const [name, why] of [
      ["misnamed", /names the skill "other"/],
      ["no-description", /no description/],
      ["no-file", /no SKILL\.md/],
      ["Upper", /lowercase words/],
      ["bad-yaml", /quote it/],
      ["odd-file", /a file name the server gives no URI/],
    ] as [string, RegExp][]) {
      assert.ok(!names.includes(name), name);
      assert.ok(
        s.logs.some(
          (l) => l.startsWith(`skill not served: ${name}: `) && why.test(l),
        ),
        `${name}: ${s.logs.join("\n")}`,
      );
    }
    // Said once, not at every request.
    await s.request("skills/list");
    assert.equal(
      s.logs.filter((l) => l.startsWith("skill not served: misnamed")).length,
      1,
    );
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the HQ is found the way the engine finds it: .hq/factory.yml from here up to the top of the checkout, or FACTORY_ROOT", () => {
  const { dir, skills } = checkout();
  const elsewhere = tempDir("mcp-elsewhere-");
  try {
    const hq = path.join(dir, ".hq");
    mkdirSync(path.join(dir, "a", "b"), { recursive: true });
    // From the root, a subfolder, the HQ folder and a folder inside it: the HQ's skills.
    for (const at of [
      dir,
      path.join(dir, "a", "b"),
      hq,
      path.join(hq, ".agents"),
    ]) {
      assert.deepEqual(findHq(at), { hq }, at);
      assert.deepEqual(hqSkills(at), { dir: skills }, at);
    }
    // FACTORY_ROOT names the repository that holds the HQ, wherever the command runs.
    assert.deepEqual(hqSkills(elsewhere, { FACTORY_ROOT: dir }), {
      dir: skills,
    });
    assert.match(
      hqSkills(dir, { FACTORY_ROOT: elsewhere }).problem!,
      /FACTORY_ROOT names .* which holds no \.hq\/factory\.yml/,
    );
    // A skills folder that is not the HQ's is never served: not one at the root, not one nearer.
    mkdirSync(path.join(dir, ".agents", "skills", "decoy"), {
      recursive: true,
    });
    mkdirSync(path.join(dir, "a", ".agents", "skills", "decoy"), {
      recursive: true,
    });
    assert.deepEqual(hqSkills(path.join(dir, "a")), { dir: skills });
    // A nested checkout with no HQ of its own does not reach its parent's.
    mkdirSync(path.join(dir, "inner", ".git"), { recursive: true });
    assert.match(
      findHq(path.join(dir, "inner")).problem!,
      /^no HQ: no \.hq\/factory\.yml in .*inner or above it in its checkout/,
    );
    // Outside a checkout only the folder itself is looked at.
    mkdirSync(path.join(elsewhere, "sub"));
    mkdirSync(path.join(elsewhere, ".hq"));
    writeFileSync(path.join(elsewhere, ".hq", "factory.yml"), "version: 1\n");
    assert.deepEqual(findHq(elsewhere), { hq: path.join(elsewhere, ".hq") });
    assert.match(
      findHq(path.join(elsewhere, "sub")).problem!,
      /^no HQ: no \.hq\/factory\.yml in .*sub, and FACTORY_ROOT is not set$/,
    );
    // An HQ with no skills folder says so, and nothing nearer stands in for it.
    assert.match(
      hqSkills(elsewhere).problem!,
      /^the HQ at .*\.hq: .*\.hq\/\.agents is not there$/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("coordinator mcp --skills in an adopter's HQ: from its root and from a subfolder it serves .hq/.agents/skills", () => {
  const { dir } = checkout();
  mkdirSync(path.join(dir, ".agents", "skills", "decoy"), { recursive: true });
  writeFileSync(
    path.join(dir, ".agents", "skills", "decoy", "SKILL.md"),
    "---\nname: decoy\ndescription: not the HQ's\n---\n",
  );
  mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
  const env = {
    ...process.env,
    FACTORY_ROOT: "",
    GATEWAY_SERVER: "http://127.0.0.1:1",
  };
  try {
    for (const cwd of [dir, path.join(dir, "src", "deep")]) {
      const input =
        ["server/discover", "skills/list"]
          .map((method, i) =>
            JSON.stringify({
              jsonrpc: "2.0",
              id: i + 1,
              method,
              params: { _meta: META },
            }),
          )
          .join("\n") + "\n";
      const r = spawnSync(process.execPath, [bin, "mcp", "--skills"], {
        cwd,
        encoding: "utf8",
        input,
        env,
        timeout: 20_000,
      });
      assert.equal(r.status, 0, `${cwd}: ${r.stderr}`);
      const out = r.stdout
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      const byId = (id: number) => out.find((m) => m.id === id);
      assert.deepEqual(
        byId(1).result.capabilities.extensions,
        { "io.modelcontextprotocol/skills": {} },
        cwd,
      );
      assert.deepEqual(
        byId(2).result.skills.map((k: Json) => k.frontmatter.name),
        FIXTURE_NAMES,
        cwd,
      );
    }
    // With no HQ, the command says so and does not start.
    rmSync(path.join(dir, ".hq", "factory.yml"));
    const r = spawnSync(process.execPath, [bin, "mcp", "--skills"], {
      cwd: dir,
      encoding: "utf8",
      input: "",
      env,
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--skills: no HQ: no \.hq\/factory\.yml in /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("frontmatter: the YAML a skill's head uses, read as the author wrote it, and the rest refused", () => {
  const fm = (body?: string | RegExp) =>
    frontmatter(`---\n${body}\n---\n# body\n`);
  assert.deepEqual(
    (
      fm(
        "name: a\ndescription: Plain text, with `code`, C# and a#hash # a comment",
      ) as { value?: { [x: string]: unknown } }
    ).value,
    { name: "a", description: "Plain text, with `code`, C# and a#hash" },
  );
  assert.deepEqual(
    (
      fm("name: a # a comment\ndescription: 'it''s quoted: yes'") as {
        value?: { [x: string]: unknown };
      }
    ).value,
    { name: "a", description: "it's quoted: yes" },
  );
  assert.deepEqual(
    (
      fm('name: a\ndescription: "line\\nbreak \\"q\\""') as {
        value?: { [x: string]: unknown };
      }
    ).value,
    {
      name: "a",
      description: 'line\nbreak "q"',
    },
  );
  assert.deepEqual(
    (
      fm(
        "name: a\ndescription: >\n  Folded over\n  two lines.\n\n  A new paragraph.\nlicense: Apache-2.0",
      ) as { value?: { [x: string]: unknown } }
    ).value,
    {
      name: "a",
      description: "Folded over two lines.\nA new paragraph.\n",
      license: "Apache-2.0",
    },
  );
  assert.deepEqual(
    (
      fm("name: a\ndescription: |-\n  kept\n    indented\n  lines") as {
        value?: { [x: string]: unknown };
      }
    ).value,
    { name: "a", description: "kept\n  indented\nlines" },
  );
  assert.deepEqual(
    (
      fm("name: a\ndescription: >+\n  keep\n\nlicense: x") as {
        value?: { [x: string]: unknown };
      }
    ).value,
    {
      name: "a",
      description: "keep\n\n",
      license: "x",
    },
  );
  assert.deepEqual(
    (
      fm(
        "name: a\ndescription: d\nmetadata:\n  author: someone\n  version: 1.0\n  internal: true\ncompatibility:\n  - node\n  - 'bun'",
      ) as { value?: { [x: string]: unknown } }
    ).value,
    {
      name: "a",
      description: "d",
      metadata: { author: "someone", version: 1, internal: true },
      compatibility: ["node", "bun"],
    },
  );
  assert.deepEqual(
    (
      fm("# a comment\nname: a\n\ndescription: d\nempty:\nnone: ~") as {
        value?: { [x: string]: unknown };
      }
    ).value,
    { name: "a", description: "d", empty: null, none: null },
  );
  assert.deepEqual(
    (
      frontmatter("---\r\nname: a\r\ndescription: d\r\n---\r\n") as {
        value?: { [x: string]: unknown };
      }
    ).value,
    { name: "a", description: "d" },
  );
  for (const [body, why] of [
    ["name: a\nname: b", /given twice/],
    ["name: a\ndescription: d\n  more", /several lines/],
    ["name: [a, b]", /quote it/],
    ["name: a\ndescription: {x: 1}", /quote it/],
    ["name: a\nmetadata:\n  deep:\n    deeper: x", /no deeper/],
    ["name: a\nmetadata:\n  deep: |", /k: value/],
    ["name: a\nmetadata:\n  a: 1\n    b: 2", /one level/],
    ["name: a\ndescription: >\n  folded\n    more indented", /more indented/],
    ['name: a\ndescription: "unclosed', /double-quoted/],
    ["name: a\ndescription: 0x1F", /number form/],
    ["  name: a", /indented/],
    ["- a", /not `key: value`/],
  ] as [string, RegExp][]) {
    const r = fm(body);
    assert.ok(r.problem, `${JSON.stringify(body)} is refused`);
    assert.match(r.problem, why, body);
  }
  assert.match(frontmatter("# no head\n").problem!, /does not start/);
  assert.match(frontmatter("---\nname: a\n").problem!, /not closed/);
});
