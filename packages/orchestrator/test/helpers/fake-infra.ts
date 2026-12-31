import type { CliRunner, RunResult } from "../../src/infra/cli.ts";
import type { InfraIo } from "../../src/infra/driver.ts";
import { decodeSecretName, encodeSecretName } from "../../src/infra/names.ts";
import {
  FALLBACK_STAGE,
  type SecretStore,
} from "../../src/infra/secret-store.ts";
import { unwrapValue, wrapValue } from "../../src/infra/secrets.ts";

/** The infrastructure program's side of the fakes: what it is asked, and what it answers. */
export interface FakeCall {
  /** The words before the flags every command gets (`--stack <stage> --non-interactive`). */
  args: string[];
  stage: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  input?: string;
}

type Answer = Partial<RunResult> | string | undefined;

/** `ok("text")`, or the JSON of anything else. */
const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

/** A stage's exported state, as the program prints it. */
export const exported = (resources: readonly unknown[]): string =>
  JSON.stringify({ version: 3, deployment: { resources } });

/** A preview's answer, from the steps a test wants it to hold. */
export const previewed = (
  steps: readonly {
    op: string;
    urn: string;
    type: string;
    diffs?: string[];
    keys?: string[];
  }[],
): string =>
  JSON.stringify({
    steps: steps.map((s) => ({
      op: s.op,
      urn: s.urn,
      newState: { type: s.type },
      ...(s.diffs ? { diffReasons: s.diffs } : {}),
      ...(s.keys ? { replaceReasons: s.keys } : {}),
    })),
  });

/** The stored values in memory, by stage, under the names and in the form the store keeps them. */
export function memorySecrets(
  stages: Record<string, Record<string, string>> = {},
): SecretStore & { stages: Record<string, Record<string, string>> } {
  return {
    stages,
    async passphrase(stage) {
      return `passphrase-of-${stage}`;
    },
    async read(stage) {
      return { ...stages[stage] };
    },
    async write(stage, values) {
      stages[stage] = { ...values };
    },
  };
}

/**
 * The infrastructure's seams, faked. `answer` is asked first with the command's words (`preview --json`);
 * what it leaves unanswered succeeds with an empty state, an empty preview and no outputs.
 */
export function fakeInfra(
  o: {
    secrets?: SecretStore;
    answer?: (call: FakeCall) => Answer | Promise<Answer>;
  } = {},
): { io: InfraIo; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const run: CliRunner = async (args, opts) => {
    const at = args.indexOf("--stack");
    const call: FakeCall = {
      args: args.slice(0, at),
      stage: args[at + 1]!,
      cwd: opts.cwd,
      env: opts.env,
      ...(opts.input !== undefined ? { input: opts.input } : {}),
    };
    calls.push(call);
    const said = await o.answer?.(call);
    if (said !== undefined)
      return {
        code: 0,
        stdout: "",
        stderr: "",
        ...(typeof said === "string" ? { stdout: said } : said),
      };
    const words = call.args.slice(0, 2).join(" ");
    const stdout =
      words === "stack export"
        ? exported([])
        : words === "preview --json"
          ? previewed([])
          : words === "stack output"
            ? text({})
            : "";
    return { code: 0, stdout, stderr: "" };
  };
  return {
    calls,
    io: {
      run,
      secrets: o.secrets ?? memorySecrets(),
      engine: async () => ({ url: "file:///state", env: {} }),
    },
  };
}

/**
 * The stored values of one stage, in the engine's own names and plain values: `store` is both the source
 * and the sink, so a test that mints a key pair reads it back through the same provider. The record of when
 * a value was stored (infra/secret-meta.ts) is a second entry under a `Meta…` name; those are kept in `meta`
 * (stored name to the record's JSON), so `store` holds values only.
 */
export function fakeSecretStore(
  store: Record<string, string>,
  o: {
    resources?: readonly unknown[];
    /** Asked before each value or record is written (its stored name): a throw is a store that refused it. */
    onWrite?: (storedName: string) => void | Promise<void>;
    answer?: (call: FakeCall) => Answer | Promise<Answer>;
  } = {},
): {
  io: InfraIo;
  calls: FakeCall[];
  meta: Record<string, string>;
  /** The app-wide values, by stored name. */
  fallback: Record<string, string>;
  /** The stage of every read, in order. */
  reads: string[];
  /** Every value written, in order (a record is not a value). */
  writes: { stage: string; name: string; value: string }[];
} {
  const meta: Record<string, string> = {};
  const fallback: Record<string, string> = {};
  const writes: { stage: string; name: string; value: string }[] = [];
  const reads: string[] = [];
  const read = (stage: string): Record<string, string> =>
    stage === FALLBACK_STAGE
      ? { ...fallback }
      : {
          ...Object.fromEntries(
            Object.entries(store).map(([k, v]) => [
              encodeSecretName(k),
              wrapValue(v),
            ]),
          ),
          ...meta,
        };
  const infra = fakeInfra({
    answer: (c) =>
      o.resources && c.args[1] === "export"
        ? exported(o.resources)
        : o.answer?.(c),
    secrets: {
      passphrase: async (stage) => `passphrase-of-${stage}`,
      read: async (stage) => {
        reads.push(stage);
        return read(stage);
      },
      async write(stage, values) {
        const had = read(stage);
        for (const [k, v] of Object.entries(values)) {
          if (had[k] === v) continue;
          await o.onWrite?.(k);
          if (!k.startsWith("Meta"))
            writes.push({
              stage,
              name: decodeSecretName(k)!,
              value: unwrapValue(v),
            });
          if (stage === FALLBACK_STAGE) fallback[k] = v;
          else if (k.startsWith("Meta")) meta[k] = v;
          else store[decodeSecretName(k)!] = unwrapValue(v);
        }
        for (const k of Object.keys(had)) {
          if (k in values) continue;
          if (stage === FALLBACK_STAGE) delete fallback[k];
          else if (k.startsWith("Meta")) delete meta[k];
          else delete store[decodeSecretName(k)!];
        }
      },
    },
  });
  return { ...infra, meta, fallback, reads, writes };
}

/** Seams whose every use fails: a verb that must not open the state, or one that meets a store that is down. */
export function brokenInfra(message: string): InfraIo {
  const fail = async (): Promise<never> => {
    throw new Error(message);
  };
  return {
    run: fail,
    engine: fail,
    secrets: { passphrase: fail, read: fail, write: fail },
  };
}
