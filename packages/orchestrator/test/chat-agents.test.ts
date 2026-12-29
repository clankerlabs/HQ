import * as fs from "node:fs";
import * as path from "node:path";
import {
  readDevcontainer,
  type ReadDevcontainerOptions,
} from "../src/devcontainer/read.js";
import { REPO_ROOT } from "./helpers/specs.js";

/**
 * `agents.chat` names the coding agents that answer in the app's chat. `harnesses` is the list,
 * `harness` the one-agent shorthand, and the resolved manifest always carries the list
 * (`agents.chat.harnesses`), which is what `factory-start` reads.
 */
const EXAMPLE = path.join(
  REPO_ROOT,
  "examples",
  "chat-agents",
  ".devcontainer",
  "devcontainer.json",
);
const OPTS: ReadDevcontainerOptions = {
  label: "devcontainer.json",
  hostRef: "./hosts/dev-host.yml",
  access: { github: { users: ["octocat"] } },
  repo: { name: "acme-api", url: "https://github.com/acme/acme-api" },
};

type Json = Record<string, unknown>;
const base = (): Json =>
  JSON.parse(
    fs
      .readFileSync(EXAMPLE, "utf8")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/,(\s*[}\]])/g, "$1"),
  ) as Json;

/** The shipped example with `agents.chat` replaced (`undefined` leaves the key out). */
function withChat(chat: unknown, more: Json = {}) {
  const dc = base();
  const rep = (dc.customizations as { orchestrator: Json }).orchestrator;
  const agents = { ...(rep.agents as Json), ...more };
  if (chat === undefined) delete agents.chat;
  else agents.chat = chat;
  rep.agents = agents;
  return readDevcontainer(dc, OPTS);
}

function chatOf(chat: unknown, more: Json = {}) {
  const r = withChat(chat, more);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.manifest.agents.chat;
}

describe("agents.chat.harnesses", () => {
  it("the shipped example turns on all three, in the order written", () => {
    const r = readDevcontainer(JSON.stringify(base()), OPTS);
    if (!r.ok) throw new Error(r.errors.join("\n"));
    expect(r.manifest.agents.chat).toEqual({
      enabled: true,
      harnesses: ["claude", "codex", "antigravity"],
      listen: "owner",
      worktrees: true,
    });
  });

  it("a list of one, two or three resolves to that list, and every name is accepted", () => {
    for (const harnesses of [
      ["codex"],
      ["antigravity", "claude"],
      ["claude", "codex", "antigravity"],
    ]) {
      expect(chatOf({ harnesses }).harnesses).toEqual(harnesses);
    }
  });

  it("the default is every agent the container sets up, each in worktrees of its own after the first", () => {
    const all = {
      enabled: true,
      harnesses: ["claude", "codex", "antigravity"],
      listen: "owner",
      worktrees: true,
    };
    expect(chatOf(undefined)).toEqual(all);
    expect(chatOf({ listen: "workspace" })).toEqual({
      ...all,
      listen: "workspace",
    });
    expect(chatOf(undefined, { codex: false }).harnesses).toEqual([
      "claude",
      "antigravity",
    ]);
    expect(
      chatOf(undefined, { codex: false, antigravity: false }).harnesses,
    ).toEqual(["claude"]);
  });

  it("`harness` is the shorthand for a list of one, and the resolved manifest does not carry it", () => {
    for (const h of ["claude", "codex", "antigravity"]) {
      const c = chatOf({ harness: h });
      expect(c.harnesses).toEqual([h]);
      expect(c).not.toHaveProperty("harness");
    }
  });

  it("setting both is an error that says they are the same setting", () => {
    const r = withChat({ harness: "codex", harnesses: ["codex"] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join("\n")).toMatch(
      /`harness` and `harnesses` are the same setting/,
    );
  });

  it("an empty list, a name twice and an unknown name are errors", () => {
    const empty = withChat({ harnesses: [] });
    expect(empty.ok).toBe(false);
    if (!empty.ok)
      expect(empty.errors.join("\n")).toMatch(/at least one coding agent/);
    const twice = withChat({ harnesses: ["codex", "claude", "codex"] });
    expect(twice.ok).toBe(false);
    if (!twice.ok)
      expect(twice.errors.join("\n")).toMatch(
        /each coding agent is listed once/,
      );
    for (const bad of [["gemini"], "claude", [1]]) {
      expect(withChat({ harnesses: bad }).ok).toBe(false);
    }
    expect(withChat({ harness: "gemini" }).ok).toBe(false);
  });

  it("`enabled: false` is kept beside a list, and an unknown key is still refused", () => {
    expect(chatOf({ enabled: false, harnesses: ["codex"] })).toEqual({
      enabled: false,
      harnesses: ["codex"],
      listen: "owner",
      worktrees: true,
    });
    expect(withChat({ harnesses: ["codex"], threads: 4 }).ok).toBe(false);
  });
});

describe("agents.chat.worktrees", () => {
  it("is on unless it is turned off", () => {
    expect(chatOf(undefined).worktrees).toBe(true);
    expect(chatOf({ harnesses: ["claude", "codex"] }).worktrees).toBe(true);
    expect(
      chatOf({ harnesses: ["claude", "codex"], worktrees: false }).worktrees,
    ).toBe(false);
  });

  it("`true` is kept beside a list, beside the shorthand and beside `listen`", () => {
    expect(chatOf({ harnesses: ["claude", "codex"], worktrees: true })).toEqual(
      {
        enabled: true,
        harnesses: ["claude", "codex"],
        listen: "owner",
        worktrees: true,
      },
    );
    expect(chatOf({ harness: "codex", worktrees: true })).toEqual({
      enabled: true,
      harnesses: ["codex"],
      listen: "owner",
      worktrees: true,
    });
    expect(chatOf({ worktrees: true, listen: "workspace" }).listen).toBe(
      "workspace",
    );
  });

  it("is a yes or a no: anything else is refused", () => {
    for (const bad of ["yes", 1, null, ["claude"]])
      expect(
        withChat({ harnesses: ["claude", "codex"], worktrees: bad }).ok,
      ).toBe(false);
  });

  it("is in the published schema with its default, and the resolved manifest always carries it", () => {
    const schema = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "schemas", "devcontainer-customizations.v1.json"),
        "utf8",
      ),
    ) as {
      properties: { agents: { properties: { chat: Json } } };
    };
    const chat = schema.properties.agents.properties.chat as {
      default: Json;
      properties: Record<string, { default?: unknown; type?: string }>;
    };
    expect(chat.properties.worktrees).toMatchObject({
      type: "boolean",
      default: true,
    });
    expect(chat.default).toEqual({
      enabled: true,
      listen: "owner",
      worktrees: true,
    });
  });
});
