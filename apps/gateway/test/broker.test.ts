// The repository gate and the pod broker, against a fake GitHub with a real
// RS256 GitHub App key. Capabilities are minted here with node:crypto exactly
// as CLANKER.NET's engine mints them, so this is also the cross-implementation
// contract: gateway (WebCrypto, in workerd) must accept what the engine signs.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import {
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { sleep, tempDir } from "@clankerlabs/common/testing";
import { testServer, client, fakeGithub } from "./helpers.ts";
import { agentBase } from "../src/broker/routes.ts";
import type { FakeApp } from "./helpers.ts";
import { podCapability } from "./kit.ts";

const BROKER_SECRET = "a-broker-secret-of-at-least-32-characters!";
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" }, // as GitHub hands it out
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const APP: FakeApp & Required<Pick<FakeApp, "permissions">> = {
  id: 424242,
  publicKey,
  installations: {
    "clankerlabs/apps": 11,
    "clankerlabs/web": 12,
    "clankerlabs/readonly": 13,
  },
  permissions: {
    "clankerlabs/apps": {
      octocat: "write",
      hubot: "read",
      maintainer: "maintain",
      newbie: "write",
    },
    "clankerlabs/web": { octocat: "admin", hubot: "write", newbie: "write" },
    "clankerlabs/readonly": { octocat: "write" },
  },
};
let gh: Awaited<ReturnType<typeof fakeGithub>>;
let srv: Awaited<ReturnType<typeof testServer>>;
let dir: string;

// The engine's construction (packages/orchestrator/src/container/broker.ts).
const POD_REPOS = ["clankerlabs/apps", "clankerlabs/web"];
function podHeaders(
  subject: string,
  repos = POD_REPOS,
  secret = BROKER_SECRET,
) {
  const canonical = [...new Set(repos.map((r) => r.toLowerCase()))].sort();
  return {
    authorization: `Bearer ${podCapability(secret, subject, repos)}`,
    "x-factory-subject": subject,
    "x-factory-repos": canonical.join(","),
  };
}
async function broker(p: string, headers: Record<string, string>) {
  const r = await fetch(srv.url + p, { method: "POST", headers });
  const ct = r.headers.get("content-type") ?? "";
  return {
    status: r.status,
    stage: r.headers.get("x-factory-broker-stage"),
    challenge: r.headers.get("www-authenticate"),
    body: ct.includes("json")
      ? await r.text().then(JSON.parse)
      : await r.text(),
  };
}
async function signIn(githubToken: string, agent?: string) {
  const r = await fetch(`${srv.url}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ github_token: githubToken, agent }),
  });
  return { status: r.status, data: await r.text().then(JSON.parse) };
}

before(async () => {
  gh = await fakeGithub({
    users: {
      ghp_octo: { login: "OctoCat", id: 1001 },
      ghp_hubot: { login: "hubot", id: 1002 },
      ghp_stranger: { login: "stranger", id: 1003 },
      ghp_maint: { login: "maintainer", id: 1004 },
      ghp_newbie: { login: "newbie", id: 1005 },
    },
    app: APP,
  });
  dir = tempDir("cb-broker-");
  const keyFile = path.join(dir, "app.pem");
  writeFileSync(keyFile, privateKey, { mode: 0o600 });
  srv = await testServer({
    viaCli: true, // exercises `serve`, GATEWAY_*_FILE and the environment-only secrets
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_REPOS: "clankerlabs/apps",
      GATEWAY_GITHUB_APP_ID: String(APP.id),
      GATEWAY_ACCESS_RECHECK_S: "10",
      GATEWAY_PUBLIC_ORIGIN: "https://gateway.example.com",
    },
    secrets: {
      GATEWAY_GITHUB_APP_KEY_FILE: keyFile,
      GATEWAY_BROKER_SECRET: BROKER_SECRET,
    },
  });
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await gh?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("secrets stay out of the rendered config file", () => {
  const config = readFileSync(path.join(srv.dataDir, "workerd.capnp"), "utf8");
  assert.ok(
    !config.includes("PRIVATE KEY") && !config.includes(BROKER_SECRET),
    "no secret in workerd.capnp",
  );
  assert.match(
    config,
    /\(name = "GATEWAY_GITHUB_APP_KEY", fromEnvironment = "GATEWAY_GITHUB_APP_KEY"\)/,
  );
  assert.match(
    config,
    /\(name = "GATEWAY_BROKER_SECRET", fromEnvironment = "GATEWAY_BROKER_SECRET"\)/,
  );
  assert.match(
    config,
    /\(name = "GATEWAY_GITHUB_REPOS", text = "clankerlabs\/apps"\)/,
  );
});

test("the repository gate: push access to a gate repository admits, read access does not", async () => {
  const open = await (await fetch(`${srv.url}/auth/config`))
    .text()
    .then(JSON.parse);
  assert.ok(
    !("repos" in open) && !JSON.stringify(open).includes("clankerlabs/apps"),
    "a stranger is not told which repositories gate sign-in",
  );
  let r = await signIn("ghp_hubot");
  assert.equal(r.status, 403);
  assert.equal(r.data.code, "no_repo_access");
  assert.match(
    r.data.detail,
    /hubot has no push access to clankerlabs\/apps \(hubot holds read on clankerlabs\/apps\)/,
  );
  r = await signIn("ghp_stranger");
  assert.equal(r.data.code, "no_repo_access");
  assert.match(r.data.detail, /not a collaborator/);
  r = await signIn("ghp_maint");
  assert.equal(r.status, 201, "maintain counts as push");
  r = await signIn("ghp_octo");
  assert.equal(r.status, 201);
  assert.equal(r.data.login, "octocat");
  const cfg = await (
    await fetch(`${srv.url}/auth/config`, {
      headers: { authorization: `Bearer ${r.data.token}` },
    })
  )
    .text()
    .then(JSON.parse);
  assert.deepEqual(cfg.repos, ["clankerlabs/apps"], "a signed-in person is");
  // The App asked with an installation token scoped to one repository, and
  // to metadata only: a permission lookup needs no write permission.
  const t = gh.minted.find((m) => m.installation === 11);
  assert.deepEqual(t!.repositories, ["apps"]);
  assert.deepEqual(t!.permissions, { metadata: "read" });
});

test("losing push access on GitHub locks the person out at the next recheck", async () => {
  const { data } = await signIn("ghp_maint");
  const c = client(srv.url, "gate", { token: data.token });
  assert.equal((await c("GET", "/")).status, 200);
  APP.permissions["clankerlabs/apps"]!.maintainer = "read";
  try {
    assert.equal(
      (await c("GET", "/")).status,
      200,
      "within the recheck window the last answer stands",
    );
    await sleep(10_500);
    const r = await c("GET", "/");
    assert.equal(r.status, 403);
    assert.equal(r.data.code, "no_repo_access");
    APP.permissions["clankerlabs/apps"]!.maintainer = "write";
    await sleep(10_500);
    assert.equal(
      (await c("GET", "/")).status,
      200,
      "regaining access lets them back in",
    );
  } finally {
    APP.permissions["clankerlabs/apps"]!.maintainer = "write";
  }
});

// The same four vectors CLANKER.NET's tests/broker-contract.test.ts pins its
// engine to: if either side changes the construction, both suites go red.
test("broker: brokerCapability produces the vectors the engine is pinned to", async () => {
  const { brokerCapability } = await import("../src/broker/capability.ts");
  const vectors = [
    [
      "s3cret",
      "github:42",
      ["o/a"],
      "a9f78b3738a7e9b395b1546ca178aab9960bdb4d208afd3f2c8b8204aaa34f0c",
    ],
    [
      "s3cret",
      "github:1",
      ["o/a", "o/b"],
      "7456d3de0ca356bb3a7660937c4863cffb9faa4b238835e0b0f05cefec29c8a7",
    ],
    [
      "another secret with spaces",
      "github:9007199254740",
      ["o/z"],
      "cbd822be7f5ab704d2ea3b193dd85dfd5b5ef5f2c1d0809c3dafd16c26d133d0",
    ],
    [
      "s3cret",
      "gitlab:x-7",
      ["some-org/repo.name"],
      "d9846ec6d43daee4755bc162d42832358154da11cf324dbc50a49f1e9499da1e",
    ],
  ] as [string, string, string[], string][];
  for (const [secret, subject, repos, want] of vectors) {
    assert.equal(
      await brokerCapability(secret, subject, repos),
      want,
      `${subject} ${repos}`,
    );
  }
});

test("broker: the capability is the engine's, and nothing else passes", async () => {
  const subject = "github:1001";
  let r = await broker("/broker/git-credential?repo=clankerlabs/apps", {});
  assert.equal(r.status, 401);
  assert.equal(
    r.challenge,
    'Basic realm="factory-broker"',
    "git is told to ask its helper",
  );
  r = await broker(
    "/broker/git-credential?repo=clankerlabs/apps",
    podHeaders(subject, POD_REPOS, "a-different-secret-entirely-xxxxxxxxx"),
  );
  assert.equal(r.status, 401);
  const widened = {
    ...podHeaders(subject),
    "x-factory-repos": "clankerlabs/apps,clankerlabs/web,clankerlabs/secret",
  };
  assert.equal(
    (await broker("/broker/git-credential?repo=clankerlabs/secret", widened))
      .status,
    401,
    "a widened list fails the MAC",
  );
  const otherPerson = {
    ...podHeaders(subject),
    "x-factory-subject": "github:1002",
  };
  assert.equal(
    (await broker("/broker/git-credential?repo=clankerlabs/apps", otherPerson))
      .status,
    401,
    "a different person fails the MAC",
  );
  const unsorted = {
    ...podHeaders(subject),
    "x-factory-repos": "clankerlabs/web,clankerlabs/apps",
  };
  assert.equal(
    (await broker("/broker/git-credential?repo=clankerlabs/apps", unsorted))
      .status,
    401,
    "the list must be canonical",
  );
  assert.equal((await fetch(`${srv.url}/broker/git-credential`)).status, 405);
});

test("broker: git credentials for a signed-in person with push access", async () => {
  const h = podHeaders("github:1001");
  let r = await broker("/broker/git-credential?repo=clankerlabs/apps", h);
  assert.equal(r.status, 200, r.body);
  assert.match(r.body, /^username=x-access-token\npassword=ghs_\d+_11\n$/);
  assert.equal(r.stage, "granted");
  // Basic auth with the capability as the password, as git sends it.
  const basic = {
    ...h,
    authorization: `Basic ${Buffer.from(`x:${podCapability(BROKER_SECRET, "github:1001", POD_REPOS)}`).toString("base64")}`,
  };
  assert.equal(
    (await broker("/broker/git-credential?repo=clankerlabs/web", basic)).status,
    200,
  );
  r = await broker("/broker/git-credential?repo=clankerlabs/other", h);
  assert.equal(r.status, 404);
  assert.equal(r.stage, "allowlist");
  r = await broker("/broker/git-credential", h);
  assert.equal(r.status, 400);
  r = await broker(
    "/broker/git-credential?repo=clankerlabs/apps&scope=actions",
    h,
  );
  assert.equal(r.status, 400, "the git path only answers git credentials");
  r = await broker("/broker/git-credential?probe=1", h);
  assert.equal(r.status, 204);
  r = await broker("/broker/git-credential?repo=clankerlabs/apps&probe=1", h);
  assert.equal(r.status, 204);
  assert.equal(r.stage, "granted");
});

// The expiry proof the engine mints beside the capability (packages/orchestrator/src/container/broker.ts).
function engineExpiry(
  secret: string,
  subject: string,
  repos: string[],
  epoch: number,
  expires: number,
) {
  const canonical = [...new Set(repos.map((r) => r.toLowerCase()))].sort();
  const key = createHmac("sha256", secret)
    .update("factory-git-broker")
    .digest("hex");
  const mac = createHmac("sha256", key)
    .update(
      `pod-repos-expiry-v1\nepoch=${epoch}\nexp=${expires}\n${subject}\n${canonical.join(",")}`,
    )
    .digest("hex");
  return `${expires}.${mac}`;
}
const inSeconds = (n: number) => Math.floor(Date.now() / 1000) + n;

test("broker: the expiry proof is the engine's; a capability renews by a new proof and ends at its time", async () => {
  const { brokerExpiry } = await import("../src/broker/capability.ts");
  const subject = "github:1001";
  const q = "/broker/git-credential?repo=clankerlabs/apps&probe=1";
  const withProof = (proof?: string | null) => ({
    ...podHeaders(subject),
    ...(proof === null ? {} : { "x-factory-expiry": proof }),
  });
  const week = engineExpiry(
    BROKER_SECRET,
    subject,
    POD_REPOS,
    0,
    inSeconds(7 * 86400),
  );
  assert.equal(
    await brokerExpiry(BROKER_SECRET, subject, POD_REPOS, 0, 1900000000),
    engineExpiry(BROKER_SECRET, subject, POD_REPOS, 0, 1900000000),
    "gateway and the engine make the same bytes",
  );
  assert.equal(
    (await broker(q, withProof(week))).status,
    204,
    "a proof in the future",
  );
  assert.equal(
    (await broker(q, withProof(null))).status,
    204,
    "no proof: a pod from before there was one, accepted while the server does not require one",
  );
  const past = await broker(
    q,
    withProof(
      engineExpiry(BROKER_SECRET, subject, POD_REPOS, 0, inSeconds(-5)),
    ),
  );
  assert.equal(past.status, 401, "a proof in the past");
  assert.equal(past.stage, "expired");
  assert.match(past.body, /re-provision the pod to renew it/);
  const forged = [
    [
      "another person's",
      engineExpiry(
        BROKER_SECRET,
        "github:1002",
        POD_REPOS,
        0,
        inSeconds(86400),
      ),
    ],
    [
      "another list's",
      engineExpiry(
        BROKER_SECRET,
        subject,
        ["clankerlabs/apps"],
        0,
        inSeconds(86400),
      ),
    ],
    [
      "another epoch's",
      engineExpiry(BROKER_SECRET, subject, POD_REPOS, 1, inSeconds(86400)),
    ],
    [
      "another key's",
      engineExpiry(
        "a-different-secret-entirely-xxxxxxxxx",
        subject,
        POD_REPOS,
        0,
        inSeconds(86400),
      ),
    ],
    // The time moved without the MAC: someone stretching a proof that ran out.
    ["a stretched", `${inSeconds(30 * 86400)}.${week.split(".")[1]}`],
  ];
  for (const [what, proof] of forged)
    assert.equal((await broker(q, withProof(proof))).status, 401, what);
  for (const proof of [
    "",
    "soon",
    "123",
    `${inSeconds(60)}`,
    `${inSeconds(60)}.zz`,
  ])
    assert.equal(
      (await broker(q, withProof(proof))).status,
      401,
      `malformed: ${JSON.stringify(proof)}`,
    );
  assert.equal(
    (
      await broker(
        q,
        withProof(
          engineExpiry(
            BROKER_SECRET,
            subject,
            POD_REPOS,
            0,
            inSeconds(400 * 86400),
          ),
        ),
      )
    ).status,
    401,
    "further out than a capability may live",
  );
  // Renewal is a new proof for the same capability: the capability itself did not change.
  const renewed = engineExpiry(
    BROKER_SECRET,
    subject,
    POD_REPOS,
    0,
    inSeconds(90 * 86400),
  );
  assert.equal((await broker(q, withProof(renewed))).status, 204);
  // The proof rides on every route a capability opens, not only the probe.
  assert.equal(
    (
      await broker(
        "/broker/git-credential?repo=clankerlabs/apps",
        withProof(
          engineExpiry(BROKER_SECRET, subject, POD_REPOS, 0, inSeconds(-5)),
        ),
      )
    ).status,
    401,
  );
  assert.equal(
    (await broker("/broker/agent-token?name=pod", withProof(renewed))).status,
    200,
  );
});

test("broker: refusals name the stage", async () => {
  // hubot never signed in (the gate refused him) and is resolved on GitHub;
  // the same gate applies here, so write on web alone buys nothing.
  let r = await broker(
    "/broker/git-credential?repo=clankerlabs/web",
    podHeaders("github:1002"),
  );
  assert.equal(r.status, 403);
  assert.equal(r.stage, "access");
  assert.equal(
    (await broker("/broker/git-credential?probe=1", podHeaders("github:1002")))
      .status,
    403,
  );
  assert.equal(
    (await broker("/broker/git-credential?probe=1", podHeaders("github:9999")))
      .status,
    404,
    "no such GitHub account",
  );
  assert.equal(
    (await broker("/broker/git-credential?probe=1", podHeaders("gitlab:1001")))
      .status,
    404,
    "only github subjects are people",
  );
  // The maintainer signed in, but has only read on web... add it to the pod's list.
  APP.permissions["clankerlabs/web"]!.maintainer = "read";
  r = await broker(
    "/broker/git-credential?repo=clankerlabs/web",
    podHeaders("github:1004"),
  );
  assert.equal(r.status, 403);
  assert.equal(r.stage, "access");
  // a string, not a pattern: the repository is written out in full, so the text matches whatever it is called
  assert.ok(
    r.body.includes("does not currently have write access to clankerlabs/web"),
    r.body,
  );
});

test("broker: github-token answers JSON with the asked scope", async () => {
  const h = podHeaders("github:1001");
  let r = await broker(
    "/broker/github-token?repo=clankerlabs/web&scope=actions",
    h,
  );
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.scope, "actions");
  assert.equal(r.body.repo, "clankerlabs/web");
  const t = gh.minted.find((m) => m.token === r.body.token);
  assert.deepEqual(t!.permissions, { actions: "write", metadata: "read" });
  assert.deepEqual(t!.repositories, [r.body.repo.split("/")[1]]);
  r = await broker("/broker/github-token?repo=clankerlabs/web", h);
  assert.equal(r.body.scope, "git");
  r = await broker("/broker/github-token?repo=clankerlabs/web&scope=admin", h);
  assert.equal(r.status, 400);
  // Tokens are cached until close to expiry: asking again mints nothing new.
  const before = gh.minted.length;
  await broker("/broker/github-token?repo=clankerlabs/web&scope=actions", h);
  assert.equal(gh.minted.length, before);
});

test("broker: no token a pod can ask for may write a workflow file", async () => {
  const h = podHeaders("github:1001");
  // The git credential, the default JSON token and every named scope: none holds `workflows`.
  // (A token is cached, so what an earlier test minted counts: the whole list is read.)
  await broker("/broker/git-credential?repo=clankerlabs/web", h);
  for (const scope of ["git", "actions", "issues"]) {
    const r = await broker(
      `/broker/github-token?repo=clankerlabs/web&scope=${scope}`,
      h,
    );
    assert.equal(r.status, 200, scope);
  }
  const asked = gh.minted.map((m) => m.permissions);
  assert.ok(asked.length > 0);
  assert.ok(
    !asked.some((p) => "workflows" in p!),
    `a token asked for the workflows permission: ${JSON.stringify(asked)}`,
  );
  const git = gh.minted.find((m) => m.permissions!.contents === "write");
  assert.deepEqual(git!.permissions, { contents: "write" });
  // The workflows scope does not exist.
  const w = await broker(
    "/broker/github-token?repo=clankerlabs/web&scope=workflows",
    h,
  );
  assert.equal(w.status, 400);
});

test("broker: an agent token's server is the address pods reach the gateway at, else the public origin", () => {
  const at = new URL("http://traefik/broker/agent-token");
  assert.equal(
    agentBase({ GATEWAY_PUBLIC_ORIGIN: "https://gateway.example.com" }, at),
    "https://gateway.example.com",
  );
  assert.equal(
    agentBase(
      {
        GATEWAY_PUBLIC_ORIGIN: "https://local-gateway.tail1234.ts.net",
        GATEWAY_POD_ORIGIN: "http://traefik",
      },
      at,
    ),
    "http://traefik",
    "a pod cannot open a name of the tailnet",
  );
  assert.equal(
    agentBase(
      {
        GATEWAY_PUBLIC_ORIGIN: "http://gateway.localhost",
        GATEWAY_POD_ORIGIN: "http://traefik/",
      },
      at,
    ),
    "http://traefik",
  );
  assert.equal(
    agentBase({}, at),
    "http://traefik",
    "no public origin: the address asked at",
  );
});

test("broker: agent tokens for pods", async () => {
  const h = podHeaders("github:1001");
  let r = await broker("/broker/agent-token", h);
  assert.equal(r.status, 200);
  assert.equal(r.body.agent, "octocat.pod");
  assert.equal(r.body.base, "https://gateway.example.com");
  assert.ok(r.body.expires_at - Date.now() <= 7 * 864e5 + 1000);
  const c = client(srv.url, "pods", { token: r.body.token });
  assert.equal(
    (await c("POST", "/agents/octocat.pod/heartbeat", {})).status,
    200,
    "the token works and acts as octocat.pod",
  );
  r = await broker("/broker/agent-token?name=web", h);
  assert.equal(r.body.agent, "octocat.web");
  assert.equal(
    (await broker("/broker/agent-token?name=bad.name", h)).status,
    400,
  );
  assert.equal(
    (await broker("/broker/agent-token", podHeaders("github:1002"))).status,
    403,
    "a person the gate refuses gets nothing",
  );
});

test("broker: a pod's several chat agents each get a token of their own, naming only that agent", async () => {
  const h = podHeaders("github:1001");
  const names = [
    "pod-claude",
    "pod-codex",
    "pod-agy",
    `${"a".repeat(24)}-claude`,
  ];
  const got = [];
  for (const name of names) {
    const r = await broker(`/broker/agent-token?name=${name}`, h);
    assert.equal(r.status, 200, name);
    assert.equal(r.body.agent, `octocat.${name}`);
    got.push(r.body);
  }
  assert.equal(
    new Set(got.map((g) => g.token)).size,
    names.length,
    "no two agents share a token",
  );
  // A token acts as its own agent and as no other.
  const claude = client(srv.url, "pods", { token: got[0].token });
  assert.equal(
    (await claude("POST", "/agents/octocat.pod-claude/heartbeat", {})).status,
    200,
  );
  assert.notEqual(
    (await claude("POST", "/agents/octocat.pod-codex/heartbeat", {})).status,
    200,
    "Claude's token is not Codex's",
  );
});

test("broker: a pod keeps working for a developer who has not signed in yet, who can push the gate repository", async () => {
  // newbie never ran `coordinator login`: the capability names them, GitHub
  // says who github:1005 is, and the gate admits them.
  const h = podHeaders("github:1005");
  let r = await broker("/broker/git-credential?repo=clankerlabs/web", h);
  assert.equal(r.status, 200);
  assert.match(r.body, /^username=x-access-token\npassword=ghs_/);
  assert.equal((await broker("/broker/git-credential?probe=1", h)).status, 204);
  r = await broker("/broker/agent-token?name=web", h);
  assert.equal(r.status, 200);
  assert.equal(r.body.agent, "newbie.web");
  // Losing push on the gate repository loses the pod's credential too.
  APP.permissions["clankerlabs/apps"]!.newbie = "read";
  assert.equal(
    (
      await broker(
        "/broker/git-credential?repo=clankerlabs/web",
        podHeaders("github:1005"),
      )
    ).status,
    403,
  );
  APP.permissions["clankerlabs/apps"]!.newbie = "write";
});

test("broker: an unconfirmed developer's stage says why, so an operator can tell the causes apart", async () => {
  // No such GitHub account: the lookup answers 404.
  const h = podHeaders("github:9999");
  let r = await broker("/broker/git-credential?probe=1", h);
  assert.equal(r.status, 404);
  assert.equal(r.stage, "person-no-account");
  // A refusal body says the same in words, for a person reading git's output.
  r = await broker("/broker/git-credential?repo=clankerlabs/web", h);
  assert.equal(r.status, 404);
  assert.match(r.body, /has not signed in to gateway yet/);
});

test("broker: an installation without the write permissions still gives a pod a read credential, and the App's own lookups ask for metadata only", async () => {
  const h = podHeaders("github:1001", [...POD_REPOS, "clankerlabs/readonly"]);
  // The installation holds read only: GitHub answers 422 to a write token request.
  APP.maxPermissions = { contents: "read", metadata: "read" };
  try {
    const before = gh.minted.length;
    const r = await broker(
      "/broker/git-credential?repo=clankerlabs/readonly",
      h,
    );
    assert.equal(r.status, 200, "the pod can still clone and pull");
    assert.match(r.body, /^username=x-access-token\npassword=ghs_/);
    const asked = gh.minted.slice(before).map((m) => m.permissions);
    assert.deepEqual(
      asked.at(-1),
      { contents: "read", metadata: "read" },
      "the credential is the read fallback",
    );
    // The identity and permission lookups never ask for more than metadata: they work on any installation.
    assert.ok(
      asked.some(
        (p) => JSON.stringify(p) === JSON.stringify({ metadata: "read" }),
      ),
    );
    assert.ok(
      !asked.some((p) => p!.workflows),
      "no lookup asks for the workflows permission",
    );
  } finally {
    delete APP.maxPermissions;
  }
});

test("no GitHub token or App key reaches the disk", () => {
  const files: string[] = [];
  const walk = (d: string) =>
    readdirSync(d).forEach((f) =>
      statSync(path.join(d, f)).isDirectory()
        ? walk(path.join(d, f))
        : files.push(path.join(d, f)),
    );
  walk(srv.dataDir);
  for (const f of files) {
    const bytes = readFileSync(f).toString("latin1");
    for (const secret of ["ghp_octo", "ghs_", "PRIVATE KEY", BROKER_SECRET]) {
      assert.ok(
        !bytes.includes(secret),
        `${path.relative(srv.dataDir, f)} holds ${secret}`,
      );
    }
  }
});
