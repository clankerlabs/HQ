import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import type { HostSpec } from "../schema/host.js";

/**
 * THE KUBECONFIG every way into a cluster starts from: the declaration of a pod's stage (its provider
 * reads the file) and the `kube` transport (exec, logs, waits). One reader, so both refuse the same
 * kubeconfigs for the same reasons, and an exec plugin runs only where the host spec allows it.
 */

interface KubeconfigFile {
  "current-context"?: string;
  contexts?: { name: string; context?: { user?: string } }[];
  users?: {
    name: string;
    user?: {
      exec?: { command?: string };
      "auth-provider"?: { name?: string };
    };
  }[];
}

/**
 * The kubeconfig the engine reaches the cluster with: the one file the standard `KUBECONFIG` names,
 * else `~/.kube/config`. Refused, with the reason, when there is none (the engine writes no credential
 * of its own for a cluster), when `KUBECONFIG` lists more than one (kubectl merges them; the provider
 * reads one), and when the context's user signs in by running a program (`exec`) or an auth plugin
 * (`auth-provider`): the provider would run it inside the engine's stage, so it runs only where the
 * host spec allows it (`transport.kube.allowExecPlugins`).
 */
export function kubeconfigOf(
  env: NodeJS.ProcessEnv,
  opts: { context?: string | undefined; allowExec?: boolean | undefined } = {},
): string {
  const listed = (env.KUBECONFIG ?? "")
    .split(path.delimiter)
    .filter((p) => p.trim() !== "");
  if (listed.length > 1)
    throw new Error(
      `KUBECONFIG lists ${listed.length} files and the engine reads one: merge them (\`kubectl config view --flatten > <file>\`) and name that file`,
    );
  const named = listed[0];
  const file =
    named ?? (env.HOME ? path.join(env.HOME, ".kube", "config") : undefined);
  if (!file || !fs.existsSync(file))
    throw new Error(
      `no kubeconfig to reach the cluster with: ${named ? `${named} (KUBECONFIG) does not exist` : "set KUBECONFIG, or write ~/.kube/config"}`,
    );
  const config = (yaml.parse(fs.readFileSync(file, "utf8")) ??
    {}) as KubeconfigFile;
  const name = opts.context ?? config["current-context"];
  if (!name)
    throw new Error(
      `${file} has no current context, and the host names none (\`transport.kube.context\`)`,
    );
  const context = (config.contexts ?? []).find((c) => c.name === name);
  if (!context) throw new Error(`${file} has no context ${name}`);
  const user = (config.users ?? []).find(
    (u) => u.name === context.context?.user,
  )?.user;
  const runs = user?.exec
    ? `runs the program \`${user.exec.command ?? "?"}\` to sign in (\`exec\`)`
    : user?.["auth-provider"]
      ? `signs in with the \`${user["auth-provider"].name ?? "?"}\` auth plugin (\`auth-provider\`)`
      : undefined;
  if (runs && opts.allowExec !== true)
    throw new Error(
      `the context ${name} of ${file} ${runs}, which the engine would run inside its stage: allow it with \`transport.kube.allowExecPlugins: true\` in the host spec, or use a context whose user holds a token or a client certificate`,
    );
  return path.resolve(file);
}

/** What the `kube` transport reaches a cluster with: the kubeconfig file, the context, and whether a sign-in program may run. */
export interface KubeTarget {
  /** The one kubeconfig file (absolute). Its contents never leave the transport. */
  kubeconfig: string;
  /** The context; absent: the file's current one. */
  context?: string | undefined;
  /** The context's user may sign in by running a program (`transport.kube.allowExecPlugins`). */
  allowExecPlugins: boolean;
}

/** The target a host on `transport.provider: kube` names, its kubeconfig checked (`kubeconfigOf`). */
export function kubeTargetOf(
  spec: Pick<HostSpec, "transport">,
  env: NodeJS.ProcessEnv,
): KubeTarget {
  const kube = spec.transport.kube;
  const allowExecPlugins = kube?.allowExecPlugins === true;
  return {
    kubeconfig: kubeconfigOf(env, {
      context: kube?.context,
      allowExec: allowExecPlugins,
    }),
    ...(kube?.context ? { context: kube.context } : {}),
    allowExecPlugins,
  };
}
