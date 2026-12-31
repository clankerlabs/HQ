#!/usr/bin/env node
// Stands in for `terraform` on `test/fixtures/terraform-stage`: the subcommands the engine runs for a stage, with
// the same JSON and the same refusals. infra/terraform-stage.test.ts runs the same cases against the real program
// where it is installed.
import * as fs from "node:fs";
import * as path from "node:path";
import { fail } from "./fake-terraform-fail.ts";

const [sub, ...args] = process.argv.slice(2);
const data = process.env.TF_DATA_DIR!;
type Vars = { size?: string; release?: string; password?: string };
type Values = Record<string, unknown>;
const read = (f: string, or?: object) =>
  fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : or;
const write = (f: string, v: object) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(v));
};

const all = (name: string) =>
  args
    .filter((a) => a.startsWith(`${name}=`))
    .map((a) => a.slice(name.length + 1));
if (process.env.REPLICATOR_STATE_TOKEN) fail("it holds the engine's own token");
const env = path.join(data, "environment");
const workspace = fs.existsSync(env) ? fs.readFileSync(env, "utf8") : "default";
const stateOf = (w: string) => `state/${w}.json`;
const state: Vars = read(stateOf(workspace), {});
const WEB = 'terraform_data.web["a::b"]';
const resource = (address: string, values: Values) => ({
  address,
  type: "terraform_data",
  mode: "managed",
  values,
});
const held = (s: Vars) =>
  s.password === undefined
    ? []
    : [
        resource("terraform_data.database", {
          input: { size: s.size, password: s.password },
        }),
        resource(WEB, { triggers_replace: s.release }),
      ];
const change = (
  address: string,
  actions: string[],
  before: Values | null,
  after: Values | null | undefined,
  more: Values = {},
) => ({
  address,
  type: "terraform_data",
  change: { actions, before, after, after_unknown: {}, ...more },
});

switch (sub) {
  case "version":
    console.log(JSON.stringify({ terraform_version: "1.17.3" }));
    break;
  case "init":
    if (!all("-backend-config").length) fail("no backend");
    write(path.join(data, "terraform.tfstate"), { backend: { type: "local" } });
    break;
  case "workspace": {
    const name = args.at(-1)!;
    if (args[0] === "delete") {
      if (held(read(stateOf(name), {})).length) fail("Workspace is not empty");
      fs.rmSync(stateOf(name), { force: true });
    } else {
      if (args.includes("-or-create=true") && !fs.existsSync(stateOf(name)))
        write(stateOf(name), {});
      fs.writeFileSync(env, name);
    }
    break;
  }
  case "plan": {
    if (fs.existsSync("locked"))
      fail("Error acquiring the state lock\n\nLock Info:\n  ID:        lock-1");
    const vars: Vars = { size: "small", release: "1" };
    for (const f of all("-var-file"))
      if (f.endsWith(".json")) Object.assign(vars, read(f));
      else vars.size = /size = "(.*)"/.exec(fs.readFileSync(f, "utf8"))![1];
    // Somebody deleted `web` by hand; `database` was only read back with a value the provider fills in.
    const drifted = fs.existsSync("drifted");
    const [db, stored] = held(state).map((r) => r.values);
    const web = drifted ? undefined : stored;
    const [wantDb, wantWeb] = held(vars).map((r) => r.values);
    const step = (
      address: string,
      was: Values | undefined,
      is: Values | undefined,
      same: (was: Values, is: Values | undefined) => object,
    ) =>
      args.includes("-destroy")
        ? was && change(address, ["delete"], was, null)
        : !was
          ? change(address, ["create"], null, is)
          : JSON.stringify(was) === JSON.stringify(is)
            ? change(address, ["no-op"], was, is)
            : same(was, is);
    write(all("-out")[0]!, {
      vars,
      destroy: args.includes("-destroy"),
      plan: {
        resource_changes: [
          step("terraform_data.database", db, wantDb, (was, is) =>
            change("terraform_data.database", ["update"], was, is, {
              after_unknown: { input: {}, output: true },
            }),
          ),
          step(WEB, web, wantWeb, (was, is) =>
            change(WEB, ["delete", "create"], was, is, {
              after_unknown: { id: true },
              replace_paths: [["triggers_replace"]],
            }),
          ),
        ].filter(Boolean),
        ...(drifted
          ? {
              resource_drift: [
                change(
                  "terraform_data.database",
                  ["update"],
                  { a: 1 },
                  { a: 2 },
                ),
                change(WEB, ["delete"], { a: 1 }, null),
              ],
            }
          : {}),
      },
    });
    if (process.env.PROVIDER_TOKEN_FILE)
      console.log(
        `signed in with ${fs.readFileSync(process.env.PROVIDER_TOKEN_FILE, "utf8").length} characters`,
      );
    console.log(`Plan for password ${vars.password}`);
    break;
  }
  case "show":
    if (args.at(-1) !== "-no-color")
      console.log(JSON.stringify(read(args.at(-1)!).plan));
    else
      console.log(
        JSON.stringify(
          held(state).length
            ? {
                values: {
                  root_module: {
                    resources: held(state).slice(0, 1),
                    child_modules: [{ resources: held(state).slice(1) }],
                  },
                },
              }
            : { format_version: "1.0" },
        ),
      );
    break;
  case "apply": {
    const { vars, destroy } = read(args.at(-1)!);
    write(stateOf(workspace), destroy ? {} : vars);
    break;
  }
  case "output":
    console.log(
      JSON.stringify(
        held(state).length
          ? {
              url: {
                value: `https://${workspace}.acme.example`,
                sensitive: false,
              },
              database_url: {
                value: `postgres://app:${state.password}@db`,
                sensitive: true,
              },
            }
          : {},
      ),
    );
    break;
  case "force-unlock":
    if (args.at(-1) !== "lock-1") fail("no such lock");
    fs.rmSync("locked");
    break;
  default:
    fail(`no subcommand ${sub}`);
}
