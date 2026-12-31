// The exporter, executed on a fixture git repository: a tag, a manifest, a template and a dogfood file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  existsSync,
  cpSync,
} from "node:fs";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import * as classifier from "../../src/replicator/lib/classify.ts";
import * as exporter from "../../src/replicator/lib/export.ts";

const { exportRevision } = exporter;
const libDir = path.join(
  import.meta.dirname,
  "..",
  "..",
  "src",
  "replicator",
  "lib",
);

function sh(cwd: string, args: string[], env: Record<string, string> = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
      GIT_AUTHOR_DATE: "2026-11-01T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-11-01T10:00:00Z",
      ...env,
    },
  });
}

/** A fixture repository at one tagged commit. `files` maps path -> content (or {exec, content}, or {link: target}). */
type FixtureFile =
  | string
  | { exec?: boolean; content?: string | Buffer; link?: string };

function fixture(
  files: Record<string, FixtureFile>,
  manifest: Record<string, unknown>,
) {
  const dir = tempDir("cn-export-");
  sh(dir, ["init", "-q", "-b", "main"]);
  mkdirSync(path.join(dir, "replicas", "lib"), { recursive: true });
  for (const f of ["classify.ts", "render.ts"])
    cpSync(path.join(libDir, f), path.join(dir, "replicas", "lib", f));
  const all: Record<string, FixtureFile> = {
    "replicas/hq.json": JSON.stringify(manifest, null, 2),
    ...files,
  };
  for (const [p, v] of Object.entries(all)) {
    const abs = path.join(dir, p);
    mkdirSync(path.dirname(abs), { recursive: true });
    if (typeof v === "object" && v.link) {
      symlinkSync(v.link, abs);
      sh(dir, ["add", p]);
      continue;
    }
    const content = typeof v === "string" ? v : v.content;
    writeFileSync(abs, content ?? "");
    if (typeof v === "object" && v.exec)
      sh(dir, ["update-index", "--add", "--chmod=+x", p]);
    else sh(dir, ["add", p]);
  }
  sh(dir, ["commit", "-q", "-m", "release"]);
  sh(dir, ["tag", "v1.0.0"]);
  return dir;
}

const MANIFEST = {
  version: 1,
  export: ["src/**", "bin/**"],
  exclude: ["src/internal/**", "replicas/**"],
  replace: {
    "README.md": "replicas/hq/public/README.md",
    "replica.json": "replicas/hq/public/replica.json.tpl",
  },
  add: { NOTICE: "replicas/hq/public/NOTICE" },
};
const FILES = {
  "src/index.ts": "export const x = 1;\n",
  "src/internal/secret-plan.ts": "dogfood only\n",
  "bin/run.sh": { exec: true, content: "#!/bin/sh\necho hi\n" },
  "README.md": "maintainer readme\n",
  "replica.json": '{"engineRepository":"clankerlabs/HQ"}\n',
  "replicas/hq/public/README.md":
    "# {{repository}}\nimage {{imageNamespace}}\n",
  "replicas/hq/public/replica.json.tpl":
    '{"engineRepository":"{{repository}}","docsUrl":"{{docsUrl}}","schemaBase":"{{schemaBase}}","imageNamespace":"{{imageNamespace}}","defaultApiOrigin":"{{defaultApiOrigin}}"}\n',
  "replicas/hq/public/NOTICE": "notice for {{repository}}\n",
};

const tmpOut = () => tempDir("cn-export-out-");

test("exports the classified tree: exports carried, excluded left out, templates rendered, executable bit kept", () => {
  const repo = fixture(FILES, MANIFEST);
  try {
    const out = tmpOut();
    const r = exportRevision({
      cwd: repo,
      rev: "v1.0.0",
      owner: "acme",
      apiOrigin: "https://api.acme.example",
      out,
    });
    assert.ok(existsSync(path.join(out, "src/index.ts")));
    assert.ok(
      !existsSync(path.join(out, "src/internal/secret-plan.ts")),
      "excluded files stay out",
    );
    assert.ok(
      !existsSync(path.join(out, "replicas/hq.json")),
      "the export tooling stays out",
    );
    assert.equal(
      readFileSync(path.join(out, "README.md"), "utf8"),
      "# acme/hq\nimage ghcr.io/acme\n",
    );
    const dj = JSON.parse(readFileSync(path.join(out, "replica.json"), "utf8"));
    assert.equal(dj.engineRepository, "acme/hq");
    assert.equal(dj.defaultApiOrigin, "https://api.acme.example");
    assert.equal(
      readFileSync(path.join(out, "NOTICE"), "utf8"),
      "notice for acme/hq\n",
    );
    assert.ok(
      statSync(path.join(out, "bin/run.sh")).mode & 0o100,
      "the executable bit survives",
    );
    assert.match(r.source, /^[0-9a-f]{40}$/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an added file that is not text is carried byte for byte", () => {
  const picture = Buffer.from([0x47, 0x49, 0x46, 0x00, 0xff, 0xfe, 0x80, 0x0a]);
  const repo = fixture(
    { ...FILES, "replicas/hq/public/demo.gif": { content: picture } },
    {
      ...MANIFEST,
      add: { ...MANIFEST.add, "demo.gif": "replicas/hq/public/demo.gif" },
    },
  );
  try {
    const out = tmpOut();
    exportRevision({
      cwd: repo,
      rev: "v1.0.0",
      owner: "acme",
      apiOrigin: "https://api.acme.example",
      out,
    });
    assert.deepEqual(readFileSync(path.join(out, "demo.gif")), picture);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the same revision and owner give the same tree, byte for byte (deterministic)", () => {
  const repo = fixture(FILES, MANIFEST);
  try {
    const a = exportRevision({
      cwd: repo,
      rev: "v1.0.0",
      owner: "acme",
      apiOrigin: "https://api.acme.example",
      out: tmpOut(),
    });
    const b = exportRevision({
      cwd: repo,
      rev: "v1.0.0",
      owner: "acme",
      apiOrigin: "https://api.acme.example",
      out: tmpOut(),
    });
    assert.equal(a.treeSha256, b.treeSha256);
    const c = exportRevision({
      cwd: repo,
      rev: "v1.0.0",
      owner: "other",
      apiOrigin: "https://api.acme.example",
      out: tmpOut(),
    });
    assert.notEqual(
      a.treeSha256,
      c.treeSha256,
      "a different owner is a different tree",
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the marker names the source revision and the manifest that classified it, with the commit's date", () => {
  const repo = fixture(FILES, MANIFEST);
  try {
    const out = tmpOut();
    exportRevision({
      cwd: repo,
      rev: "v1.0.0",
      owner: "acme",
      apiOrigin: "https://api.acme.example",
      out,
    });
    const m = JSON.parse(
      readFileSync(path.join(out, ".replica/source.json"), "utf8"),
    );
    assert.equal(m.source.tag, "v1.0.0");
    assert.deepEqual(
      Object.keys(m.source).sort(),
      ["committedAt", "tag"],
      "no revision and no name of the source repository",
    );
    assert.equal(
      m.source.committedAt,
      "2026-11-01T10:00:00Z",
      "the date is the commit's, so a re-run is identical",
    );
    assert.match(m.manifestSha256, /^[0-9a-f]{64}$/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an unclassified file stops the export and names it (break-then-fix)", () => {
  const repo = fixture({ ...FILES, "new-folder/thing.ts": "new\n" }, MANIFEST);
  try {
    assert.throws(
      () =>
        exportRevision({
          cwd: repo,
          rev: "v1.0.0",
          owner: "acme",
          apiOrigin: "https://api.acme.example",
          out: tmpOut(),
        }),
      /new-folder\/thing\.ts: not classified/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a stale manifest entry stops the export", () => {
  const repo = fixture(FILES, {
    ...MANIFEST,
    export: [...MANIFEST.export, "gone/**"],
  });
  try {
    assert.throws(
      () =>
        exportRevision({
          cwd: repo,
          rev: "v1.0.0",
          owner: "acme",
          apiOrigin: "https://api.acme.example",
          out: tmpOut(),
        }),
      /stale: export gone\/\*\*/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an entry the manifest names optional may match nothing; any other that matches nothing still stops the export", () => {
  const manifest = {
    ...MANIFEST,
    exclude: [...MANIFEST.exclude, "maybe/**"],
    optional: ["maybe/**"],
  };
  const call = (repo: string) =>
    exportRevision({
      cwd: repo,
      rev: "v1.0.0",
      owner: "acme",
      apiOrigin: "https://api.acme.example",
      out: tmpOut(),
    });
  const repo = fixture(FILES, manifest);
  const stale = fixture(FILES, {
    ...manifest,
    exclude: [...manifest.exclude, "gone/**"],
  });
  const unknown = fixture(FILES, { ...manifest, optional: ["nowhere/**"] });
  try {
    assert.doesNotThrow(() => call(repo));
    assert.throws(() => call(stale), /stale: exclude gone\/\*\*/);
    // an optional entry is one of the manifest's own, so a typo is not a way to silence a stale one
    assert.throws(
      () => call(unknown),
      /optional is a list of entries of export or exclude/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(stale, { recursive: true, force: true });
    rmSync(unknown, { recursive: true, force: true });
  }
});

test("the owner and the API origin are validated before anything is written", () => {
  const repo = fixture(FILES, MANIFEST);
  try {
    const out = tmpOut();
    assert.throws(
      () =>
        exportRevision({
          cwd: repo,
          rev: "v1.0.0",
          owner: "acme/evil",
          apiOrigin: "https://api.acme.example",
          out,
        }),
      /owner must be/,
    );
    assert.throws(
      () =>
        exportRevision({
          cwd: repo,
          rev: "v1.0.0",
          owner: "acme",
          apiOrigin: "http://api.acme.example",
          out,
        }),
      /https/,
    );
    assert.throws(
      () =>
        exportRevision({
          cwd: repo,
          rev: "v1.0.0",
          owner: "acme",
          apiOrigin: "https://api.acme.example/x",
          out,
        }),
      /no path/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a tracked link is carried as a link, when what it points at is carried too", () => {
  const manifest = {
    ...MANIFEST,
    export: [...MANIFEST.export, "tools/skills", "skills/**"],
  };
  const files = {
    ...FILES,
    "skills/one/SKILL.md": "# one\n",
    "tools/skills": { link: "../skills" },
  };
  const repo = fixture(files, manifest);
  try {
    const out = tmpOut();
    const args = {
      cwd: repo,
      rev: "v1.0.0",
      owner: "acme",
      apiOrigin: "https://api.acme.example",
    };
    const r = exportRevision({ ...args, out });
    const link = path.join(out, "tools/skills");
    assert.ok(lstatSync(link).isSymbolicLink(), "a link, not a file");
    assert.equal(readlinkSync(link), "../skills", "the target as committed");
    assert.equal(
      readFileSync(path.join(link, "one/SKILL.md"), "utf8"),
      "# one\n",
      "and it resolves inside the copy",
    );
    assert.deepEqual(r.links, ["tools/skills"]);
    // The link is part of the tree's identity: the same revision hashes the same, a retargeted one differs.
    assert.equal(
      exportRevision({ ...args, out: tmpOut() }).treeSha256,
      r.treeSha256,
    );
    const other = fixture(
      {
        ...files,
        "skills/two/SKILL.md": "# two\n",
        "tools/skills": { link: "../skills/two" },
      },
      manifest,
    );
    try {
      assert.notEqual(
        exportRevision({ ...args, cwd: other, out: tmpOut() }).treeSha256,
        r.treeSha256,
      );
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a link to something the copy does not carry stops the export and names it", () => {
  const args = {
    rev: "v1.0.0",
    owner: "acme",
    apiOrigin: "https://api.acme.example",
  };
  const cases = {
    "an excluded target": "../src/internal",
    "a path out of the tree": "../../elsewhere",
    "an absolute path": "/etc",
    "nothing at all": "../missing",
  };
  for (const [what, target] of Object.entries(cases)) {
    const repo = fixture(
      { ...FILES, "tools/link": { link: target } },
      { ...MANIFEST, export: [...MANIFEST.export, "tools/link"] },
    );
    try {
      assert.throws(
        () => exportRevision({ ...args, cwd: repo, out: tmpOut() }),
        /link tools\/link -> .* points at nothing the copy carries/,
        what,
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

// ── what a target declares (D3) ──────────────────────────────────────────────────────────────────────

const DECLARED = {
  siteDomain: "hq.acme.example",
  pagesProject: "acme-hq",
  stateAccountId: "0123456789abcdef0123456789abcdef",
};
const DECLARING_MANIFEST = {
  ...MANIFEST,
  declared: { add: { "release.yml": "replicas/hq/public/release.yml" } },
};
const DECLARING_FILES = {
  ...FILES,
  "replicas/hq/public/README.md":
    "# {{repository}}\n{{#siteDomain}}\nsite {{siteDomain}} on {{pagesProject}} (state {{stateAccountId}})\n{{/siteDomain}}\n{{^siteDomain}}\nno site\n{{/siteDomain}}\n",
  "replicas/hq/public/release.yml": "account: {{stateAccountId}}\n",
};

test("a target that declares nothing gets a copy that names no site and carries no release file", () => {
  const repo = fixture(DECLARING_FILES, DECLARING_MANIFEST);
  try {
    const out = tmpOut();
    exportRevision({
      cwd: repo,
      rev: "v1.0.0",
      owner: "acme",
      apiOrigin: "https://api.acme.example",
      out,
    });
    assert.equal(
      readFileSync(path.join(out, "README.md"), "utf8"),
      "# acme/hq\nno site\n",
    );
    assert.ok(!existsSync(path.join(out, "release.yml")));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a target that declares its values gets them in the sections of the templates, and the declared files", () => {
  const repo = fixture(DECLARING_FILES, DECLARING_MANIFEST);
  try {
    const out = tmpOut();
    exportRevision({
      cwd: repo,
      rev: "v1.0.0",
      owner: "acme",
      apiOrigin: "https://api.acme.example",
      declared: DECLARED,
      out,
    });
    assert.equal(
      readFileSync(path.join(out, "README.md"), "utf8"),
      "# acme/hq\nsite hq.acme.example on acme-hq (state 0123456789abcdef0123456789abcdef)\n",
    );
    assert.equal(
      readFileSync(path.join(out, "release.yml"), "utf8"),
      "account: 0123456789abcdef0123456789abcdef\n",
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the declared values are whole, from the closed list, each in its own shape", () => {
  const repo = fixture(DECLARING_FILES, DECLARING_MANIFEST);
  try {
    const run = (declared: Record<string, string>) =>
      exportRevision({
        cwd: repo,
        rev: "v1.0.0",
        owner: "acme",
        apiOrigin: "https://api.acme.example",
        declared,
        out: tmpOut(),
      });
    const { siteDomain, ...noDomain } = DECLARED;
    assert.throws(
      () => run(noDomain),
      /declare siteDomain and pagesProject together or neither: siteDomain is missing/,
    );
    const { stateAccountId, ...noAccount } = DECLARED;
    assert.throws(() => run(noAccount), /declare stateAccountId/);
    assert.throws(
      () => run({ stateAccountId }),
      /stateAccountId alone declares nothing/,
    );
    assert.throws(
      () => run({ ...DECLARED, other: "x" }),
      /not a declared value/,
    );
    assert.throws(
      () => run({ ...DECLARED, siteDomain: "not a host" }),
      /siteDomain is not a valid/,
    );
    assert.throws(
      () => run({ ...DECLARED, stateAccountId: "ABC" }),
      /stateAccountId is not a valid/,
    );
    // A domain is at most 52 characters and a project at most 56: the environment file stays as the formatter writes it.
    assert.throws(
      () => run({ ...DECLARED, siteDomain: `${"a".repeat(50)}.example` }),
      /siteDomain is not a valid/,
    );
    assert.throws(
      () => run({ ...DECLARED, pagesProject: "p".repeat(57) }),
      /pagesProject is not a valid/,
    );
    run({ ...DECLARED, pagesProject: "p".repeat(56) });
    assert.ok(siteDomain);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// The web app is declared like the landing page, by a pair of its own, and the account comes with either.
const APP = { appDomain: "app.acme.example", appPagesProject: "acme-app" };
const APP_FILES = {
  ...DECLARING_FILES,
  "replicas/hq/public/README.md":
    "# {{repository}}\n{{#stateAccountId}}\n{{#siteDomain}}\nsite {{siteDomain}}\n{{/siteDomain}}\n{{#appDomain}}\napp {{appDomain}} on {{appPagesProject}}\n{{/appDomain}}\n{{/stateAccountId}}\n{{^stateAccountId}}\nnothing\n{{/stateAccountId}}\n",
};

test("a target that declares its web app gets it, with or without the landing page, and none gets none", () => {
  const repo = fixture(APP_FILES, DECLARING_MANIFEST);
  try {
    const run = (declared: Record<string, string>) => {
      const out = tmpOut();
      exportRevision({
        cwd: repo,
        rev: "v1.0.0",
        owner: "acme",
        apiOrigin: "https://api.acme.example",
        declared,
        out,
      });
      return readFileSync(path.join(out, "README.md"), "utf8");
    };
    const state = { stateAccountId: DECLARED.stateAccountId };
    assert.equal(run({}), "# acme/hq\nnothing\n");
    assert.equal(
      run({ ...APP, ...state }),
      "# acme/hq\napp app.acme.example on acme-app\n",
    );
    assert.equal(run(DECLARED), "# acme/hq\nsite hq.acme.example\n");
    assert.equal(
      run({ ...DECLARED, ...APP }),
      "# acme/hq\nsite hq.acme.example\napp app.acme.example on acme-app\n",
    );
    const { appDomain } = APP;
    assert.throws(
      () => run({ appDomain, ...state }),
      /declare appDomain and appPagesProject together or neither: appPagesProject is missing/,
    );
    assert.throws(
      () => run({ ...DECLARED, ...APP, appDomain: DECLARED.siteDomain }),
      /two projects on two domains/,
    );
    assert.throws(
      () =>
        run({ ...DECLARED, ...APP, appPagesProject: DECLARED.pagesProject }),
      /two projects on two domains/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a copy is exported with the manifest of the replica it is for, and a manifest that is not one is refused", () => {
  const mine = {
    version: 1,
    export: ["src/**", "bin/**", "README.md"],
    exclude: ["src/internal/**", "replicas/**", "replica.json"],
    replace: {},
  };
  const repo = fixture(
    {
      ...FILES,
      "replicas/mine.json": JSON.stringify(mine),
      "replicas/partial.json": JSON.stringify({ ...mine, export: ["src/**"] }),
    },
    MANIFEST,
  );
  try {
    const out = tmpOut();
    const r = exportRevision({
      cwd: repo,
      rev: "v1.0.0",
      owner: "acme",
      apiOrigin: "https://api.acme.example",
      manifest: "replicas/mine.json",
      out,
    });
    // This manifest exports the readme as it is, where the default one replaces it with its template.
    assert.equal(
      readFileSync(path.join(out, "README.md"), "utf8"),
      "maintainer readme\n",
    );
    assert.ok(!existsSync(path.join(out, "replica.json")));
    assert.match(r.source, /^[0-9a-f]{40}$/);
    const marker = JSON.parse(
      readFileSync(path.join(out, ".replica/source.json"), "utf8"),
    ) as { manifestSha256: string };
    assert.notEqual(marker.manifestSha256, "");
    const call = (manifest: string) =>
      exportRevision({
        cwd: repo,
        rev: "v1.0.0",
        owner: "acme",
        apiOrigin: "https://api.acme.example",
        manifest,
        out: tmpOut(),
      });
    assert.throws(() => call("replicas/absent.json"), /is not at v1\.0\.0/);
    for (const bad of [
      "../x.json",
      "/etc/x.json",
      "replicas/x.txt",
      "a//b.json",
    ])
      assert.throws(() => call(bad), /\.json file named by a relative path/);
    // An unclassified file is named against the manifest in use, not the default one.
    assert.throws(
      () => call("replicas/partial.json"),
      /not classified; add it to export, exclude or replace in replicas\/partial\.json/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a copy of a copy names its own owner: the display name of the owner before it is rewritten as the repository and the namespace are", () => {
  const repo = fixture(
    {
      ...FILES,
      "replica.json": JSON.stringify({
        engineRepository: "initech/hq",
        ownerName: "Initech Systems",
        imageNamespace: "ghcr.io/initech",
      }),
      "README.md": "Run by Initech Systems (initech/hq).\n",
    },
    {
      ...MANIFEST,
      export: [...MANIFEST.export, "README.md"],
      replace: { "replica.json": "replicas/hq/public/replica.json.tpl" },
      exclude: ["src/internal/**", "replicas/**"],
    },
  );
  try {
    const out = tmpOut();
    exportRevision({
      cwd: repo,
      rev: "v1.0.0",
      owner: "acme",
      ownerName: "Acme Works",
      apiOrigin: "https://api.acme.example",
      out,
    });
    assert.equal(
      readFileSync(path.join(out, "README.md"), "utf8"),
      "Run by Acme Works (acme/hq).\n",
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a copy of a copy names its own owner's login too: as a word or a name's start, after the reviewed rewrites, never in a longer word", () => {
  const repo = fixture(
    {
      ...FILES,
      "replica.json": JSON.stringify({
        engineRepository: "initech/hq",
        imageNamespace: "ghcr.io/initech",
      }),
      "README.md":
        "@initech/common initech/hq initechSpec() getInitechSpec initechs xinitech and info@initech.test\n",
    },
    {
      ...MANIFEST,
      export: [...MANIFEST.export, "README.md"],
      replace: { "replica.json": "replicas/hq/public/replica.json.tpl" },
      exclude: ["src/internal/**", "replicas/**"],
      // a reviewed rewrite is applied first, so the login in a phrase it words differently is not rewritten twice
      rewrite: [
        {
          from: "info@initech.test",
          to: "info@example.com",
          reason: "the contact address",
        },
      ],
    },
  );
  const short = fixture(
    {
      ...FILES,
      "replica.json": JSON.stringify({ engineRepository: "ab/hq" }),
      "README.md": "ab/x about\n",
    },
    {
      ...MANIFEST,
      export: [...MANIFEST.export, "README.md"],
      replace: { "replica.json": "replicas/hq/public/replica.json.tpl" },
      exclude: ["src/internal/**", "replicas/**"],
    },
  );
  try {
    const out = tmpOut();
    exportRevision({
      cwd: repo,
      rev: "v1.0.0",
      owner: "acme",
      apiOrigin: "https://api.acme.example",
      out,
    });
    assert.equal(
      readFileSync(path.join(out, "README.md"), "utf8"),
      "@acme/common acme/hq acmeSpec() getAcmeSpec initechs xinitech and info@example.com\n",
    );
    // a login under four characters is left for the gate to refuse, never rewritten inside a word
    const out2 = tmpOut();
    exportRevision({
      cwd: short,
      rev: "v1.0.0",
      owner: "acme",
      apiOrigin: "https://api.acme.example",
      out: out2,
    });
    assert.equal(
      readFileSync(path.join(out2, "README.md"), "utf8"),
      "ab/x about\n",
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(short, { recursive: true, force: true });
  }
});

test("the declared keys are the ones a replica entry may declare", () => {
  const configSource = readFileSync(
    path.join(
      import.meta.dirname,
      "..",
      "..",
      "src",
      "replicator",
      "targets.ts",
    ),
    "utf8",
  );
  const keys = [
    ...configSource
      .match(/REPLICA_VALUE_KEYS = \[([\s\S]*?)\] as const/)![1]!
      .matchAll(/"(\w+)"/g),
  ].map((m) => m[1]);
  assert.deepEqual(keys.sort(), Object.keys(exporter.DECLARED_VALUES).sort());
});

// ---- the review of the source files, before any rewrite ------------------------------------------------

type Review = {
  errors: string[];
  warnings: string[];
  newSince: string | null;
  newPaths: string[];
};
const exportWith = (
  repo: string,
  rev: string,
  extra: Record<string, unknown> = {},
) =>
  exportRevision({
    cwd: repo,
    rev,
    owner: "acme",
    apiOrigin: "https://api.acme.example",
    out: tmpOut(),
    ...extra,
  } as Parameters<typeof exportRevision>[0]) as ReturnType<
    typeof exportRevision
  > & { review: Review };

/** Another release on top of a fixture: files written, the manifest replaced when given, a commit and a tag. */
function release(
  repo: string,
  tag: string,
  files: Record<string, string>,
  manifest?: Record<string, unknown>,
) {
  const all = {
    ...files,
    ...(manifest
      ? { "replicas/hq.json": JSON.stringify(manifest, null, 2) }
      : {}),
  };
  for (const [p, c] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    writeFileSync(path.join(repo, p), c);
    sh(repo, ["add", p]);
  }
  sh(repo, ["commit", "-q", "-m", `release ${tag}`]);
  sh(repo, ["tag", tag]);
}

const REASON = "a reviewed reason, written out";

test("a public-looking literal in a source file stops the export before the rewrites can hide it, and names the rule, never the text", () => {
  // the address is rewritten by the manifest (corp.io -> example.com), so the copy alone would look clean
  const email = ["ops", "corp.io"].join("@");
  const manifest = {
    ...MANIFEST,
    rewrite: [{ from: "corp.io", to: "example.com", reason: REASON }],
  };
  const repo = fixture(
    { ...FILES, "src/a.ts": `contact ${email}\n` },
    manifest,
  );
  try {
    const out = tmpOut();
    let message = "";
    try {
      exportWith(repo, "v1.0.0", { out });
    } catch (e) {
      message = (e as Error).message;
    }
    assert.match(
      message,
      /src\/a\.ts:1: an email address outside the example domains/,
    );
    assert.match(message, /before the rewrites/);
    assert.ok(!message.includes(email), "the text is never printed");
    assert.ok(!existsSync(path.join(out, "src/a.ts")), "nothing was written");
    // the report mode returns the same findings and writes the copy
    const r = exportWith(repo, "v1.0.0", { review: "report" });
    assert.equal(r.review.errors.length, 1);
    // the entry that lifts it: the reviewed address, by value
    const reviewed = {
      ...manifest,
      gate: {
        shapes: "error",
        allow: [{ rule: "public-email", value: email, reason: REASON }],
      },
    };
    const ok = fixture(
      { ...FILES, "src/a.ts": `contact ${email}\n` },
      reviewed,
    );
    try {
      assert.deepEqual(exportWith(ok, "v1.0.0").review.errors, []);
    } finally {
      rmSync(ok, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a name of the deployment inside a longer host stops the export unless gate.rewritten lists the whole token; an entry that matches nothing is refused", () => {
  const files = {
    ...FILES,
    "replica.json": JSON.stringify({
      engineRepository: "initech/hq",
      imageNamespace: "ghcr.io/initech",
    }),
    "src/a.ts": "const h = 'initech.example.org';\n",
  };
  const withRewritten = (...tokens: string[]) => ({
    ...MANIFEST,
    gate: {
      shapes: "error",
      allow: [],
      rewritten: tokens.map((token) => ({ token, reason: REASON })),
    },
  });
  const run = (manifest: Record<string, unknown>) => {
    const repo = fixture(files, manifest);
    try {
      return exportWith(repo, "v1.0.0", { review: "report" }).review.errors;
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  };
  assert.match(
    run(withRewritten()).join("\n"),
    /src\/a\.ts:1: a name of this deployment inside a longer word/,
  );
  // a manifest that does not declare gate.rewritten (a copy of a copy's starter) is not held to the rule
  assert.deepEqual(run(MANIFEST), []);
  assert.deepEqual(run(withRewritten("initech.example.org")), []);
  assert.match(
    run(withRewritten("initech.example.org", "gone.example.org")).join("\n"),
    /gate\.rewritten gone\.example\.org matches nothing/,
  );
  // the manifest's own validation: a token with no reason is not an entry
  assert.throws(
    () =>
      exportWith(
        fixture(files, {
          ...MANIFEST,
          gate: { shapes: "error", allow: [], rewritten: [{ token: "a.b" }] },
        }),
        "v1.0.0",
      ),
    /rewritten/,
  );
});

test("a file new since the last release must be named in acknowledged: the unnamed one stops the export, a stale entry is a warning", () => {
  const repo = fixture(FILES, { ...MANIFEST, acknowledged: [] });
  const named = fixture(FILES, { ...MANIFEST, acknowledged: [] });
  try {
    // the first release has nothing to compare with
    assert.equal(exportWith(repo, "v1.0.0").review.newSince, null);
    const file = { "src/new.ts": "export const y = 2;\n" };
    release(repo, "v1.1.0", file, {
      ...MANIFEST,
      acknowledged: [{ path: "src/other/**", reason: REASON }],
    });
    assert.throws(
      () => exportWith(repo, "v1.1.0"),
      /src\/new\.ts: a file new since v1\.0\.0 that replicas\/hq\.json does not acknowledge/,
    );
    // the repair is to name it, with a reason; an entry that names nothing new is a warning
    release(named, "v1.1.0", file, {
      ...MANIFEST,
      acknowledged: [
        { path: "src/new.ts", reason: REASON },
        { paths: ["src/never/**"], reason: REASON },
      ],
    });
    const r = exportWith(named, "v1.1.0").review;
    assert.equal(r.newSince, "v1.0.0");
    assert.deepEqual(r.newPaths, ["src/new.ts"]);
    assert.deepEqual(r.errors, []);
    assert.equal(r.warnings.length, 1);
    assert.match(
      r.warnings[0]!,
      /acknowledged src\/never\/\*\* names nothing new since v1\.0\.0/,
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(named, { recursive: true, force: true });
  }
});

test("acknowledged names a new file by a path or a glob; a manifest without the key is not held to it", () => {
  const base = fixture(FILES, MANIFEST);
  const keyed = fixture(FILES, { ...MANIFEST, acknowledged: [] });
  try {
    // no key: a new file is carried without a word
    release(base, "v1.1.0", { "src/new.ts": "export const y = 2;\n" });
    const free = exportWith(base, "v1.1.0").review;
    assert.equal(free.newSince, null);
    // the key, with the glob that names the file
    release(
      keyed,
      "v1.1.0",
      {
        "src/new/a.ts": "export const a = 1;\n",
        "src/new/b.ts": "export const b = 1;\n",
      },
      { ...MANIFEST, acknowledged: [{ path: "src/new/**", reason: REASON }] },
    );
    const r = exportWith(keyed, "v1.1.0").review;
    assert.equal(r.newSince, "v1.0.0");
    assert.deepEqual(r.newPaths, ["src/new/a.ts", "src/new/b.ts"]);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.warnings, []);
    // a pre-release is compared with the previous release of any kind; a final skips the pre-releases
    release(
      keyed,
      "v1.2.0-rc.1",
      { "src/rc.ts": "export const r = 1;\n" },
      {
        ...MANIFEST,
        acknowledged: [{ paths: ["src/new/**", "src/rc.ts"], reason: REASON }],
      },
    );
    assert.equal(exportWith(keyed, "v1.2.0-rc.1").review.newSince, "v1.1.0");
    release(
      keyed,
      "v1.2.0",
      {},
      {
        ...MANIFEST,
        acknowledged: [{ paths: ["src/rc.ts", "src/new/**"], reason: REASON }],
      },
    );
    // the final's previous release is v1.1.0, not the candidate
    const fin = exportWith(keyed, "v1.2.0").review;
    assert.equal(fin.newSince, "v1.1.0");
    assert.deepEqual(fin.newPaths, ["src/rc.ts"]);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(keyed, { recursive: true, force: true });
  }
});

test("an acknowledged entry is validated: a path or paths, no leading slash or .., and a reason", () => {
  const { parseManifest } = classifier;
  const base = { version: 1, export: [], exclude: [], replace: {} };
  const bad: unknown[] = [
    [{ reason: REASON }],
    [{ path: "a", paths: ["b"], reason: REASON }],
    [{ path: "/a", reason: REASON }],
    [{ path: "../a", reason: REASON }],
    [{ path: "a" }],
    [{ path: "a", reason: "no" }],
    "src/**",
  ];
  for (const acknowledged of bad)
    assert.throws(
      () => parseManifest({ ...base, acknowledged }),
      /acknowledged/,
      JSON.stringify(acknowledged),
    );
  assert.doesNotThrow(() =>
    parseManifest({
      ...base,
      acknowledged: [
        { path: "a/**", reason: REASON },
        { paths: ["b", "c/**"], reason: REASON },
      ],
    }),
  );
  assert.doesNotThrow(() => parseManifest({ ...base, acknowledged: [] }));
});

test("the replicator runs from its own folder alone, with no package installed: a release checks out nothing else", () => {
  const alone = tempDir("replicator-alone-");
  cpSync(path.join(import.meta.dirname, "../../src/replicator"), alone, {
    recursive: true,
  });
  for (const program of ["check", "export", "notes", "publish", "targets"]) {
    const run = spawnSync(
      process.execPath,
      ["-e", `import(${JSON.stringify(path.join(alone, `${program}.ts`))})`],
      { cwd: alone, encoding: "utf8" },
    );
    assert.doesNotMatch(run.stderr, /ERR_MODULE_NOT_FOUND/, program);
  }
});
