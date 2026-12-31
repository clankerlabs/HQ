import type { HostSpec } from "../../schema/host.ts";
import { secretName } from "../../schema/refs.ts";
import { ActionNeededError } from "../../shared/action-needed.ts";
import { readTerraformOutputs, type TerraformFolder } from "../terraform.ts";
import { maskInCi, type SecretsProvider } from "./types.ts";

/**
 * `secrets.terraform`: the names that outputs of the host's Terraform folders answer for, in front of the host's
 * own provider, which answers for every other. A repository asks for one the way it asks for any secret, and the
 * fleet file grants it the same way. A folder is read when a value of it is needed, once a run, and what it holds
 * is kept nowhere.
 */
export function withTerraformOutputs(
  store: SecretsProvider,
  spec: Pick<HostSpec, "id" | "terraform" | "secrets">,
  ctx: Pick<TerraformFolder, "cwd" | "log" | "env">,
): SecretsProvider {
  const outputs = spec.secrets.terraform;
  const mine = (name: string) => Object.hasOwn(outputs, name);
  const at = (name: string) => {
    const [folder, output] = outputs[name]!.split(".") as [string, string];
    return { folder, output, dir: spec.terraform[folder]!.dir };
  };
  const reads = new Map<string, Promise<Record<string, unknown>>>();
  const read = (folder: string) => {
    let values = reads.get(folder);
    if (!values)
      reads.set(
        folder,
        (values = (async () => {
          const block = spec.terraform[folder]!;
          const names = Object.values(block.env).map(secretName);
          return readTerraformOutputs({
            ...ctx,
            hostId: spec.id,
            name: folder,
            block,
            secrets: names.length ? await store.resolve(names) : {},
          });
        })()),
      );
    return values;
  };
  const valueOf = async (name: string): Promise<string> => {
    const { folder, output, dir } = at(name);
    const v = (await read(folder))[output];
    if (v === undefined || v === null || v === "")
      throw new ActionNeededError(
        `host ${spec.id}: ${name} is the output \`${output}\` of ${dir} (\`secrets.terraform\`), and the folder's state holds ${v === undefined ? "no such output" : "no value for it"}: apply it there first, or correct the name`,
      );
    return typeof v === "string" ? v : JSON.stringify(v);
  };
  const refuse = (name: string) =>
    new ActionNeededError(
      `${name} is the output \`${at(name).output}\` of the Terraform folder ${at(name).dir} (\`secrets.terraform\` of host ${spec.id}): change it there, or take the name out of the host spec`,
    );
  return {
    kind: store.kind,
    async resolve(names) {
      const others = names.filter((n) => !mine(n));
      const held = others.length ? await store.resolve(others) : {};
      const found: Record<string, string> = {};
      for (const n of names) if (mine(n)) found[n] = await valueOf(n);
      maskInCi(Object.values(found));
      return { ...held, ...found };
    },
    ...(store.set
      ? {
          set: async (name: string, value: string, source?: string) => {
            if (mine(name)) throw refuse(name);
            await store.set!(name, value, source);
          },
        }
      : {}),
    ...(store.remove
      ? {
          remove: async (name: string) => {
            if (mine(name)) throw refuse(name);
            await store.remove!(name);
          },
        }
      : {}),
    ...(store.meta ? { meta: () => store.meta!() } : {}),
    list: async () => [
      ...new Set([...(await store.list()), ...Object.keys(outputs)]),
    ],
    describe: () => store.describe(),
  };
}
