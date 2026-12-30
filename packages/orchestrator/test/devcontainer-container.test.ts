import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { readContainer } from "../src/devcontainer/container.js";
import { readDevcontainer } from "../src/devcontainer/read.js";

/** What a file asks of its own container (devcontainer/container.ts), and `sudo` in its setup commands (images/bin/factory-sudo). */

const at = { folder: "/home/developer/shop", home: "/home/developer" };
const read = (
  raw: Record<string, unknown>,
  service?: Record<string, unknown>,
) => readContainer(raw, service, at);

describe("the container of a dev-container file", () => {
  it("mounts: a volume and a folder in memory are the pod's; the clone and the keys have a volume already", () => {
    const r = read({
      mounts: [
        "source=shop-gems,target=/usr/local/bundle,type=volume",
        { type: "volume", source: "Cache", target: "/cache/", readonly: true },
        { type: "tmpfs", target: "/scratch" },
        "source=modules,target=/home/developer/shop/node_modules,type=volume",
        "source=keys,target=/home/vscode/.ssh,type=volume",
        "source=/repo,target=/workspaces/shop,type=bind",
      ],
    });
    expect(r.extras).toEqual({
      volumes: [
        { name: "shop-gems", target: "/usr/local/bundle" },
        { name: "cache", target: "/cache", readOnly: true },
      ],
      tmpfs: ["/scratch"],
    });
    expect(r.warnings).toEqual([]);
  });

  it("what is on the opener's machine, the host's engine and a folder of the pod's own are said", () => {
    const { extras, warnings } = read({
      mounts: [
        "source=/.aws,target=/home/vscode/.aws,type=bind",
        "source=/var/run/docker.sock,target=/var/run/docker.sock,type=bind",
        "source=x,target=/etc/x,type=volume",
        "nothing",
      ],
    });
    expect(extras).toEqual({});
    expect(warnings).toEqual([
      expect.stringContaining("/.aws is not mounted"),
      expect.stringContaining("container engine is not given"),
      expect.stringContaining("a folder of the pod's own"),
      expect.stringContaining("not a mount this engine reads"),
    ]);
  });

  it("runArgs: values, volumes, memory and limits are applied, a pod's own are passed over", () => {
    const r = read({
      runArgs: [
        "--init",
        "--name=shop",
        "-e",
        "A=b=c",
        "--shm-size=2gb",
        "--ulimit",
        "nofile=1024:2048",
        "-v",
        "db:/var/db",
        "--tmpfs",
        "/run/x:size=64m",
        "--cap-add=SYS_PTRACE",
        "--security-opt",
        "seccomp=unconfined",
        "--network=shop",
      ],
    });
    expect(r).toEqual({
      extras: {
        volumes: [{ name: "db", target: "/var/db" }],
        tmpfs: ["/run/x:size=64m"],
        shmMib: 2048,
        ulimits: { nofile: { soft: 1024, hard: 2048 } },
      },
      env: { A: "b=c" },
      warnings: [],
    });
  });

  it("what reaches the server is refused by name, wherever it is written", () => {
    const { warnings } = read(
      {
        privileged: true,
        capAdd: ["SYS_ADMIN"],
        runArgs: [
          "--privileged",
          "--device",
          "/dev/kvm",
          "--network=host",
          "--odd=1",
        ],
      },
      { devices: ["/dev/dri"], cap_add: ["NET_ADMIN"] },
    );
    const said = warnings.join("\n");
    for (const w of [
      "`cap_add NET_ADMIN`, `devices` is not granted",
      "`--privileged`, `--device /dev/kvm`, `--network=host` is not granted",
      "`capAdd SYS_ADMIN`, `privileged` is not granted",
      "`--odd=1` is not applied",
    ])
      expect(said).toContain(w);
  });

  it("the compose file's own service gives its container the same", () => {
    expect(
      read(
        {},
        {
          volumes: [{ repo: ".", target: "/w" }, "gems:/bundle", "..:/code"],
          tmpfs: "/run",
          shm_size: "128m",
          ulimits: { nproc: 65535 },
        },
      ).extras,
    ).toEqual({
      volumes: [{ name: "gems", target: "/bundle" }],
      tmpfs: ["/run"],
      shmMib: 128,
      ulimits: { nproc: { soft: 65535, hard: 65535 } },
    });
  });

  it("every command runs, in the standard's order; a recommended secret is an optional one", () => {
    const r = readDevcontainer(
      {
        image: "debian",
        initializeCommand: "cp -n .env.example ${localEnv:HOME}/.env",
        onCreateCommand: "a",
        updateContentCommand: "npm ci",
        postCreateCommand: { deps: "npm ci", seed: "b" },
        postStartCommand: "c",
        postAttachCommand: "d",
        secrets: { API_KEY: {}, FACTORY_USER: {} },
      },
      { label: "x", hostRef: "./h.yml", repo: { name: "shop" } },
    );
    if (!r.ok) throw new Error(r.errors.join());
    const names = (l: (string | { name?: string | undefined })[]) =>
      l.map((h) => (typeof h === "string" ? h : h.name));
    expect(names(r.manifest.hooks.postClone)).toEqual([
      "initializeCommand",
      "a",
    ]);
    expect(r.manifest.hooks.postClone[0]).toMatchObject({
      run: "cp -n .env.example ${HOME:-}/.env",
      fatal: false,
    });
    expect(names(r.manifest.hooks.provision)).toEqual([
      "deps",
      "seed",
      "postStartCommand",
      "postAttachCommand",
    ]);
    expect(r.manifest.env.optionalSecrets).toEqual(["API_KEY"]);
  });
});

const asRoot =
  process.getuid?.() === 0 &&
  spawnSync("setpriv", [
    "--no-new-privs",
    "--ambient-caps",
    "+cap_7",
    "--inh-caps",
    "+cap_7",
    "true",
  ]).status === 0;

describe("images/bin/factory-sudo", () => {
  const SUDO = path.resolve(__dirname, "../../../images/bin/factory-sudo");
  const caps = "+cap_0,+cap_1,+cap_3,+cap_6,+cap_7";
  const run = (args: string[], held = caps) =>
    spawnSync(
      "setpriv",
      [
        "--no-new-privs",
        "--reuid=65534",
        "--regid=65534",
        "--clear-groups",
        `--inh-caps=${held}`,
        `--ambient-caps=${held}`,
        SUDO,
        ...args,
      ],
      {
        encoding: "utf8",
        cwd: "/",
        env: { PATH: process.env.PATH, HOME: "/h" },
      },
    );
  (asRoot ? it : it.skip)(
    "is root for a process that holds the capabilities, with no privilege gained, and sudo's options mean what they do",
    () => {
      expect(run(["id", "-u"]).stdout).toBe("0\n");
      expect(
        run(["-n", "-H", "sh", "-c", 'echo "$HOME $SUDO_UID"']).stdout,
      ).toBe("/root 65534\n");
      expect(run(["-nE", "A=1 2", "sh", "-c", 'echo "$HOME $A"']).stdout).toBe(
        "/h 1 2\n",
      );
      expect(run(["-u", "nobody", "--", "id", "-u"]).stdout).toBe("65534\n");
      expect(run(["-i", "echo", "a b"]).stdout).toBe("a b\n");
      expect(run(["-u", "no-such", "id"]).status).toBe(1);
    },
  );
  (asRoot ? it : it.skip)(
    "hands a process that holds none to the real sudo, which refuses it",
    () => {
      expect(run(["-n", "id", "-u"], "-all").stdout).toBe("");
    },
  );
});
