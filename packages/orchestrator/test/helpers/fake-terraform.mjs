#!/usr/bin/env node
// Stands in for `terraform` on `test/fixtures/terraform-host`: the subcommands the engine runs, with the same
// arguments refused, the same exit codes and the same JSON. Its state is a file beside the configuration. The
// tests run the same cases against the real program where it is installed (terraform-provider.test.ts).
import * as fs from "node:fs";

const [sub, ...args] = process.argv.slice(2);
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const flag = (name) => args.find((a) => a.startsWith(`${name}=`));
const fail = (m) => {
  process.stderr.write(`Error: ${m}\n`);
  process.exit(1);
};
const STATE = "terraform.tfstate";
const state = fs.existsSync(STATE) ? read(STATE) : {};
fs.appendFileSync(
  "calls.jsonl",
  `${JSON.stringify({ sub, args, env: process.env })}\n`,
);
const declared = {
  ssh_public_key: "the owner's own",
  address: "198.51.100.7",
  size: "small",
};

switch (sub) {
  case "init":
    fs.mkdirSync(".terraform", { recursive: true });
    console.log("Terraform has been successfully initialized!");
    break;
  case "version":
    console.log(JSON.stringify({ terraform_version: "1.17.3" }));
    break;
  case "validate":
    console.log("Success! The configuration is valid.");
    break;
  case "output":
    console.log(
      JSON.stringify(
        state.address
          ? {
              address: { value: state.address, type: "string" },
              admin_password: {
                value: "sensitive-LEAK-CANARY",
                sensitive: true,
              },
              both: { value: [state.address, "198.51.100.8"] },
              servers: {
                value: { eu: state.address, us: "198.51.100.9", later: null },
              },
              pool: { value: { size: 5, tls: true } },
            }
          : {},
      ),
    );
    break;
  case "plan": {
    const vars = { ...declared };
    for (const a of args.filter((a) => a.startsWith("-var="))) {
      const [, name, value] = /^-var=([^=]+)=([\s\S]*)$/.exec(a);
      if (!(name in declared))
        fail(`Value for undeclared variable: "${name}" was assigned`);
      vars[name] = value;
    }
    const actions = args.includes("-destroy")
      ? ["delete"]
      : !state.address
        ? ["create"]
        : state.size !== vars.size
          ? ["delete", "create"]
          : ["no-op"];
    fs.writeFileSync(flag("-out").slice(5), JSON.stringify({ vars, actions }));
    console.log(`Plan: ${actions.join("/")}`);
    break;
  }
  case "show":
    console.log(
      JSON.stringify({
        resource_changes: [
          {
            address: "terraform_data.server",
            change: { actions: read(args.at(-1)).actions },
          },
        ],
      }),
    );
    break;
  case "apply": {
    const { vars, actions } = read(args.at(-1));
    fs.writeFileSync(
      STATE,
      JSON.stringify(actions[0] === "delete" ? {} : vars),
    );
    console.log("Apply complete!");
    break;
  }
  default:
    fail(`no subcommand ${sub}`);
}
