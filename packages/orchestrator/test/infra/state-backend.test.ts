import {
  folderStateRoot,
  stateFor,
  systemConfigFolder,
  STATE_TOKEN_ENV,
} from "../../src/infra/state.js";
import { stateBackend } from "../../src/host/engine.js";
import { freshSpec } from "../helpers/specs.js";
import { HostSpecSchema } from "../../src/schema/host.js";
import { infraForHost } from "../../src/infra/index.js";
import { INSTALL_CONFIG } from "../../src/infra/workdir.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * The state seam's contract: every verb gets its backend, and the home the
 * binary opens, from `stateFor` and reads nothing else off the spec.
 */
describe("stateFor", () => {
  const spec = freshSpec();
  const rep = spec.state.orchestrator!;

  it("a Cloudflare-backed spec: home cloudflare, stack <app>/<host id>, the bucket URL without any credential", () => {
    const state = stateFor(spec, {});
    expect(state.kind).toBe("orchestrator");
    expect(state.home).toBe("cloudflare");
    expect(state.app).toBe(rep.app);
    expect(state.stage).toBe(spec.id);
    expect(state.stackName).toBe(`${rep.app}/${spec.id}`);
    expect(state.backendUrl).toBe(`r2://${rep.accountId}/sst-state`);
    expect(state.describe()).toContain(rep.accountId!.slice(0, 6));
  });

  it("the credential is read only when asked: env() needs the state token and hands the home exactly its two variables", () => {
    const state = stateFor(spec, {});
    expect(() => state.env()).toThrow(new RegExp(STATE_TOKEN_ENV));
    expect(stateFor(spec, { [STATE_TOKEN_ENV]: "tok" }).env()).toEqual({
      CLOUDFLARE_API_TOKEN: "tok",
      CLOUDFLARE_DEFAULT_ACCOUNT_ID: rep.accountId!,
    });
  });

  const folderSpec = (backend: "file" | "ephemeral") => ({
    ...spec,
    state: {
      provider: "orchestrator" as const,
      orchestrator: { backend, app: rep.app },
    },
  });

  it("a file spec: home local, no account, no token, state in the user's data folder (XDG)", () => {
    const state = stateFor(folderSpec("file"), { XDG_DATA_HOME: "/srv/data" });
    expect(state.home).toBe("local");
    expect(state.backend).toBe("file");
    expect(state.stackName).toBe(`${rep.app}/${spec.id}`);
    expect(state.backendUrl).toBe("file:///srv/data/hq/state/sst/state");
    expect(state.describe()).toContain("this machine's data folder");
    expect(stateFor(folderSpec("file"), {}).backendUrl).toBe(
      `file://${path.join(os.homedir(), ".local", "share", "hq", "state", "sst", "state")}`,
    );
    // A relative value is not a base directory (the specification): the default is used.
    expect(
      stateFor(folderSpec("file"), { XDG_DATA_HOME: "rel/data" }).backendUrl,
    ).toBe(stateFor(folderSpec("file"), {}).backendUrl);
  });

  it("an ephemeral spec: the binary's folder home in the runtime folder, else the temporary folder per user", () => {
    const state = stateFor(folderSpec("ephemeral"), {
      XDG_RUNTIME_DIR: "/run/user/1000",
      XDG_DATA_HOME: "/srv/data",
    });
    expect(state.home).toBe("local");
    expect(state.backend).toBe("ephemeral");
    expect(state.backendUrl).toBe("file:///run/user/1000/hq/state/sst/state");
    expect(state.describe()).toContain("ephemeral");
    expect(state.describe()).toContain("hq state export");
    expect(
      folderStateRoot(
        "ephemeral",
        {},
        { tmpdir: () => "/tmp", uid: () => "1001" },
      ),
    ).toBe("/tmp/hq-1001/state");
  });

  it("on macOS and Windows the system places the binary's folder: file is that folder's, ephemeral is refused", () => {
    const env = { XDG_DATA_HOME: "/srv/data", XDG_RUNTIME_DIR: "/run/u" };
    const mac = stateFor(folderSpec("file"), env, "darwin");
    const support = path.join(os.homedir(), "Library", "Application Support");
    expect(mac.backendUrl).toBe(`file://${path.join(support, "sst", "state")}`);
    // Nothing is handed to the binary: it finds that folder itself.
    expect(mac.env()).toEqual({});
    expect(mac.describe()).toContain("config folder");
    const win = stateFor(
      folderSpec("file"),
      { APPDATA: "C:\\Users\\a\\AppData\\Roaming" },
      "win32",
    );
    expect(win.env()).toEqual({});
    expect(win.backendUrl).toContain("AppData");
    for (const platform of ["darwin", "win32"] as const)
      expect(() =>
        stateFor(
          folderSpec("ephemeral"),
          { ...env, APPDATA: "C:\\x" },
          platform,
        ).env(),
      ).toThrow(/is ephemeral, and on (macOS|Windows).*backend: file/);
    expect(() => systemConfigFolder("win32", {})).toThrow(/APPDATA/);
  });

  describe("a folder home on disk", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "state-folder-"));
    afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

    it("env() hands the binary the backend's folder as its config folder, made private, with the binary's tools linked in", () => {
      const env = {
        XDG_DATA_HOME: path.join(base, "data"),
        XDG_CONFIG_HOME: path.join(base, "config"),
      };
      const state = stateFor(folderSpec("file"), env);
      const root = path.join(base, "data", "hq", "state");
      expect(state.env()).toEqual({ XDG_CONFIG_HOME: root });
      expect(fs.statSync(root).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(root, "sst")).mode & 0o777).toBe(0o700);
      for (const tool of ["bin", "plugins"]) {
        const link = path.join(root, "sst", tool);
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
        expect(fs.readlinkSync(link)).toBe(
          path.join(base, "config", "sst", tool),
        );
      }
      // Idempotent: a second call changes nothing and does not fail.
      expect(state.env()).toEqual({ XDG_CONFIG_HOME: root });
    });

    it("a state folder that is a symbolic link or open to others is refused", () => {
      const data = path.join(base, "evil");
      fs.mkdirSync(path.join(data, "hq"), { recursive: true });
      fs.symlinkSync(os.tmpdir(), path.join(data, "hq", "state"));
      expect(() =>
        stateFor(folderSpec("file"), { XDG_DATA_HOME: data }).env(),
      ).toThrow(/is a symbolic link/);
      const open = path.join(base, "open");
      fs.mkdirSync(path.join(open, "hq", "state"), { recursive: true });
      fs.chmodSync(path.join(open, "hq", "state"), 0o777);
      expect(() =>
        stateFor(folderSpec("file"), { XDG_DATA_HOME: open }).env(),
      ).toThrow(/writable by others/);
    });

    it("the objects of a folder home are the binary's state folder", async () => {
      const state = stateFor(folderSpec("ephemeral"), {
        XDG_RUNTIME_DIR: path.join(base, "run"),
      });
      fs.mkdirSync(path.join(base, "run"), { mode: 0o700 });
      const objects = state.objects({});
      await objects.put(`app/${rep.app}/${spec.id}.json`, Buffer.from("{}"));
      const file = path.join(
        base,
        "run",
        "hq",
        "state",
        "sst",
        "state",
        "app",
        rep.app,
        `${spec.id}.json`,
      );
      expect(fs.readFileSync(file, "utf8")).toBe("{}");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(await objects.list(`app/${rep.app}/`)).toEqual([
        `app/${rep.app}/${spec.id}.json`,
      ]);
    });
  });

  it("an aws spec: home aws, the region as the only environment it adds, no account, no token", () => {
    const aws = {
      ...spec,
      state: {
        provider: "orchestrator" as const,
        orchestrator: {
          backend: "s3" as const,
          app: rep.app,
          region: "eu-west-1",
        },
      },
    };
    const state = stateFor(aws, {});
    expect(state.home).toBe("aws");
    expect(state.stackName).toBe(`${rep.app}/${spec.id}`);
    expect(state.backendUrl).toBe("aws://eu-west-1");
    expect(state.env()).toEqual({
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
    });
    expect(state.describe()).toContain("eu-west-1");
    expect(state.backend).toBe("s3");
    expect(() => state.objects({})).toThrow(
      /does not export, import or move an AWS state yet/,
    );
  });

  it("the host engine's stateBackend is the same factory", () => {
    expect(stateBackend(spec, {}).stackName).toBe(stateFor(spec, {}).stackName);
  });

  describe("the schema's rules for the two homes", () => {
    const parse = (orchestrator: Record<string, unknown>) =>
      HostSpecSchema.safeParse({
        ...JSON.parse(JSON.stringify(spec)),
        state: { provider: "orchestrator", orchestrator },
      });
    const messages = (r: ReturnType<typeof parse>) =>
      r.success ? [] : r.error.issues.map((i) => i.message);

    it("a bucket needs its account and a folder refuses one", () => {
      expect(parse({ app: "a", accountId: rep.accountId }).success).toBe(true);
      expect(parse({ app: "a", backend: "file" }).success).toBe(true);
      expect(parse({ app: "a", backend: "ephemeral" }).success).toBe(true);
      expect(
        messages(
          parse({ app: "a", backend: "ephemeral", accountId: rep.accountId }),
        ).join(),
      ).toContain(
        "`state.orchestrator.backend: ephemeral` keeps the state in a folder",
      );
      expect(
        parse({ app: "a", backend: "s3", region: "eu-west-1" }).success,
      ).toBe(true);
      expect(messages(parse({ app: "a", backend: "s3" })).join()).toContain(
        "`state.orchestrator.backend: s3` needs `region`",
      );
      expect(
        messages(
          parse({ app: "a", backend: "file", region: "eu-west-1" }),
        ).join(),
      ).toContain("`region` belongs to `state.orchestrator.backend: s3`");
      expect(
        messages(
          parse({
            app: "a",
            backend: "s3",
            region: "us-east-1",
            accountId: rep.accountId,
          }),
        ).join(),
      ).toContain("keeps the state in your AWS account");
      expect(messages(parse({ app: "a" })).join()).toContain(
        "`state.orchestrator.backend: r2` needs `accountId`",
      );
      expect(
        messages(
          parse({ app: "a", backend: "file", accountId: rep.accountId }),
        ).join(),
      ).toContain("keeps the state in a folder");
    });
  });

  describe("the folder a secret verb runs in", () => {
    const local = {
      ...spec,
      state: {
        provider: "orchestrator" as const,
        orchestrator: { backend: "file" as const, app: rep.app },
      },
    };
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "state-verbs-"));
    afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

    it("a bucket home installs the runtimes' packages beside the pinned ones: the program it bundles imports them", () => {
      const bucketBase = fs.mkdtempSync(
        path.join(os.tmpdir(), "state-bucket-"),
      );
      const prev = process.env.ORCHESTRATOR_WORKDIR;
      process.env.ORCHESTRATOR_WORKDIR = bucketBase;
      try {
        infraForHost(spec, stateFor(spec, { [STATE_TOKEN_ENV]: "tok" }));
      } finally {
        if (prev === undefined) delete process.env.ORCHESTRATOR_WORKDIR;
        else process.env.ORCHESTRATOR_WORKDIR = prev;
      }
      const dir = path.join(bucketBase, "orchestrator", rep.app, spec.id);
      const install = fs.readFileSync(path.join(dir, INSTALL_CONFIG), "utf8");
      for (const pkg of ["cloudflare", "docker", "command", "kubernetes"])
        expect(install).toContain(`"${pkg}"`);
      // What the program initialises stays what it was: the install list is the wider one.
      const entry = fs.readFileSync(path.join(dir, "sst.config.ts"), "utf8");
      expect(entry).not.toContain('"docker"');
    });

    it("a folder home gets an inert entry in its own folder: no program module, no provider, never the program's folder", () => {
      const prev = process.env.ORCHESTRATOR_WORKDIR;
      process.env.ORCHESTRATOR_WORKDIR = base;
      try {
        infraForHost(
          local,
          stateFor(local, {
            ...process.env,
            XDG_DATA_HOME: path.join(base, "data"),
          }),
        );
      } finally {
        if (prev === undefined) delete process.env.ORCHESTRATOR_WORKDIR;
        else process.env.ORCHESTRATOR_WORKDIR = prev;
      }
      const dir = path.join(
        base,
        "orchestrator",
        rep.app,
        `${spec.id}-secrets`,
      );
      const entry = fs.readFileSync(path.join(dir, "sst.config.ts"), "utf8");
      expect(entry).toContain('home: "local"');
      expect(entry).toContain("providers: {}");
      expect(entry).not.toContain("host-entry");
      expect(entry).not.toContain("clanker-input.json");
      expect(
        fs.existsSync(path.join(base, "orchestrator", rep.app, spec.id)),
      ).toBe(false);
    });
  });
});
