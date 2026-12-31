import * as fs from "node:fs";
import * as path from "node:path";
import { ActionNeededError } from "../shared/action-needed.ts";
import { openHostStack, targetFromOutputs } from "../host/stack.ts";
import { resolveSshTarget } from "../host/ssh-target.ts";
import { hostDir } from "../host/layout.ts";
import { shellQuote } from "../host/shell.ts";
import { machineProvider } from "../providers/machine/index.ts";
import type { PodSleep } from "../schema/fleet.ts";
import type { HostSpec } from "../schema/host.ts";
import type { ContainerDeps } from "./deps.ts";
import { sleepDir, type PodPaths } from "./layout.ts";

/**
 * Pods that sleep when nobody uses them (`sync.sleep`). The looking and the stopping are the host's:
 * `host/pod-sleep.sh`, run every minute by a systemd timer that `fleet sync` installs, so they need no
 * runner, no credential and no network. This file renders that program with the fleet's settings, installs
 * it, takes it away (which wakes every pod), and reads back what it knows.
 *
 * A sleeping pod is stopped, never removed: `net`, the volumes, the files, the name and the ssh port
 * stay. Every verb that starts or removes a pod calls `releaseLine` first, under the pod's own lock, so the
 * listener that waits for an ssh connection has given the ports back; every verb that needs the pod
 * running calls `wakeLine`.
 */

const HOST_PROGRAMS = path.resolve(import.meta.dirname, "..", "..", "host");
const program = (name: string): string =>
  fs.readFileSync(path.join(HOST_PROGRAMS, name), "utf8");

const UNIT = "hq-pod-sleep";

/**
 * More than this share of one processor since the last look, or this much traffic a minute, is somebody's work.
 * A build takes a whole processor; the development servers and databases of a pod nobody uses took 14 percent of one,
 * and its own sync fetches every minute.
 */
const BUSY_CPU_PERCENT = 50;
const BUSY_BYTES_A_MINUTE = 1024 * 1024;

/** `pod-sleep.sh` with the settings of one host at its top. */
export function sleepProgram(spec: HostSpec, sleep: PodSleep): string {
  const q = shellQuote;
  return `#!/bin/sh
SLEEP_BASE=${q(hostDir(spec))}
SLEEP_AFTER=${sleep.afterMinutes * 60}
SLEEP_MODE=${sleep.mode}
SLEEP_SSH=${sleep.wakeOnSsh ? 1 : 0}
SLEEP_WEB=${sleep.wakeOnWeb ? 1 : 0}
SLEEP_ASK=${sleep.wakeOnMessage ? 1 : 0}
SLEEP_CPU=${BUSY_CPU_PERCENT}
SLEEP_NET=${BUSY_BYTES_A_MINUTE}
SLEEP_START=${q(sleep.wake?.at ?? "")}
SLEEP_DAYS=${q(sleep.wake?.days.join(" ") ?? "")}
SLEEP_ZONE=${q(sleep.wake?.timezone ?? "UTC")}
SLEEP_SERVER=${sleep.stopServer ? 1 : 0}
SLEEP_POWEROFF="systemctl poweroff"
${program("pod-sleep.sh")}`;
}

/** Why this host cannot do what `sync.sleep` asks, or nothing: known only once the fleet's host is read. */
export function sleepRefusal(
  spec: HostSpec,
  sleep: PodSleep,
): string | undefined {
  if (!sleep.stopServer) return undefined;
  if (!machineProvider(spec).power)
    return `sync.sleep.stopServer: stopping host ${spec.id} would not end its bill (\`machine.provider: ${spec.machine.provider}\`); remove it, the pods sleep without it`;
  if (spec.gateway)
    return `sync.sleep.stopServer: host ${spec.id} runs the gateway, which the whole team signs in through, so it stays on; remove it, the pods sleep without it`;
  return undefined;
}

/** Writes the program, the listener, the unit and the timer, each only where it changed, and prints the report. */
export function sleepInstallScript(spec: HostSpec, sleep: PodSleep): string {
  const q = shellQuote;
  const dir = sleepDir(spec);
  const files: [string, string][] = [
    [`${dir}/pod-sleep.sh`, sleepProgram(spec, sleep)],
    [`${dir}/pod-wake.py`, program("pod-wake.py")],
    [
      `/etc/systemd/system/${UNIT}.service`,
      `[Unit]
Description=HQ: puts the pods nobody uses to sleep (sync.sleep)
After=docker.service

[Service]
Type=oneshot
ExecStart=/bin/sh ${dir}/pod-sleep.sh tick
`,
    ],
    [
      `/etc/systemd/system/${UNIT}.timer`,
      `[Unit]
Description=HQ: one look a minute at the pods (sync.sleep)

[Timer]
OnActiveSec=1min
OnUnitInactiveSec=1min
AccuracySec=10s

[Install]
WantedBy=timers.target
`,
    ],
  ];
  return `set -eu
if [ "$(id -u)" != 0 ] || [ ! -d /run/systemd/system ]; then echo "sleep-install=unsupported"; exit 0; fi
mkdir -p ${q(`${dir}/state`)}
put() { printf '%s' "$2" | base64 -d > "$1.next"; if cmp -s "$1.next" "$1"; then rm -f "$1.next"; else mv -f "$1.next" "$1"; fi; }
${files.map(([f, text]) => `put ${q(f)} ${Buffer.from(text, "utf8").toString("base64")}`).join("\n")}
systemctl daemon-reload
systemctl enable --quiet ${UNIT}.timer
systemctl is-active --quiet ${UNIT}.timer || systemctl start ${UNIT}.timer
echo "sleep-install=ok"
sh ${q(`${dir}/pod-sleep.sh`)} report
`;
}

/** The fleet asks for no sleep any more: every pod wakes, then the timer and the program go. */
export function sleepRemoveScript(spec: HostSpec): string {
  const q = shellQuote;
  const dir = sleepDir(spec);
  return `set -u
systemctl disable --now --quiet ${UNIT}.timer 2>/dev/null || true
sh ${q(`${dir}/pod-sleep.sh`)} off
rm -f /etc/systemd/system/${UNIT}.timer /etc/systemd/system/${UNIT}.service
systemctl daemon-reload 2>/dev/null || true
rm -rf ${q(dir)}
echo "sleep-removed=1"
`;
}

/** Under the pod's lock, before its containers are started or removed: the sleep lets go of it. */
export function releaseLine(paths: PodPaths, project: string): string {
  const q = shellQuote;
  return `if [ -f ${q(paths.sleep.script)} ]; then sh ${q(paths.sleep.script)} release ${q(project)}; fi
`;
}

/** Before the pod's lock is taken: a sleeping pod is started, and what it holds is there when this returns. */
export function wakeLine(
  paths: PodPaths,
  project: string,
  why: string,
): string {
  const q = shellQuote;
  return `if [ -f ${q(paths.sleep.asleep)} ]; then sh ${q(paths.sleep.script)} wake ${q(project)} ${q(why)} >&2; fi
`;
}

/** What the host knows of one pod's sleep. */
export interface PodSleepReport {
  pod: string;
  user: string;
  state: "awake" | "asleep" | "closed";
  /** When it was last in use, and by what (`ssh`, `cpu: 40% of one processor`); absent when the host has not looked yet. */
  lastUsedAt?: string;
  lastUse?: string;
  asleepSince?: string;
  keptAwakeUntil?: string;
  /** When an awake pod goes to sleep if nothing of it is used before then; absent where the host only watches. */
  sleepsAt?: string;
  /** What held it lately (one idle time back), the most frequent first: how many of the looks, one a minute, and why. */
  uses: { looks: number; why: string }[];
  /** The last lines the host logged about it, oldest first. */
  log: string[];
}

export function parseSleepReport(output: string): PodSleepReport[] {
  const out: PodSleepReport[] = [];
  const at = (s: unknown): string | undefined =>
    typeof s === "number" && s > 0
      ? new Date(s * 1000).toISOString().replace(".000Z", "Z")
      : undefined;
  for (const line of output.split("\n")) {
    if (!line.startsWith('{"pod":')) continue;
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const last = at(j.last);
    const since = at(j.since);
    const keep = Number(j.keep) > Number(j.now) ? at(j.keep) : undefined;
    const stop =
      j.state === "awake" && last && Number(j.after) > 0
        ? at(
            Math.max(
              Number(j.last) + Number(j.after),
              keep ? Number(j.keep) : 0,
            ),
          )
        : undefined;
    out.push({
      pod: String(j.pod),
      user: String(j.user ?? ""),
      state: j.state as PodSleepReport["state"],
      ...(last ? { lastUsedAt: last, lastUse: String(j.why ?? "") } : {}),
      ...(since ? { asleepSince: since } : {}),
      ...(keep ? { keptAwakeUntil: keep } : {}),
      ...(stop ? { sleepsAt: stop } : {}),
      uses: (Array.isArray(j.uses) ? j.uses.map(String) : []).flatMap((u) => {
        const m = /^(\d+) (.+)$/.exec(u);
        return m ? [{ looks: Number(m[1]), why: m[2]! }] : [];
      }),
      log: Array.isArray(j.log) ? j.log.map(String) : [],
    });
  }
  return out;
}

export function renderSleepReport(r: {
  host: string;
  installed: boolean;
  pods: PodSleepReport[];
}): string {
  if (!r.installed)
    return `host ${r.host}: no pod sleeps here (the fleet file sets no \`sync.sleep\`, or \`hq fleet sync\` has not run since it did)`;
  if (!r.pods.length) return `host ${r.host}: no pod`;
  return r.pods
    .flatMap((p) => [
      `${p.pod} (${p.user}): ${p.state}${p.asleepSince ? ` since ${p.asleepSince}` : ""}${p.keptAwakeUntil ? `, kept awake until ${p.keptAwakeUntil}` : ""}${p.lastUsedAt ? `; last in use ${p.lastUsedAt}${p.lastUse ? ` (${p.lastUse})` : ""}` : ""}${p.sleepsAt ? `; sleeps at ${p.sleepsAt} if nothing uses it` : ""}`,
      ...(p.state === "awake" && p.uses.length
        ? [
            `    in use lately, by the minute: ${p.uses.map((u) => `${u.looks} × ${u.why}`).join("; ")}`,
          ]
        : []),
      ...p.log.map((l) => `    ${l}`),
    ])
    .join("\n");
}

/** `fleet sleep`: what the host's own program knows, read and never changed. */
export async function readSleep(
  spec: HostSpec,
  deps: ContainerDeps,
): Promise<{ host: string; installed: boolean; pods: PodSleepReport[] }> {
  const opened = await openHostStack(spec, deps);
  const t = targetFromOutputs(spec, await opened.stack.outputs());
  const { target } = await resolveSshTarget(spec, deps, opened.secrets, t);
  const script = shellQuote(`${sleepDir(spec)}/pod-sleep.sh`);
  const out = await deps.ssh.run(
    target,
    `if [ -f ${script} ]; then echo "sleep-installed=1"; sh ${script} report; fi\n`,
  );
  return {
    host: spec.id,
    installed: /^sleep-installed=1$/m.test(out),
    pods: parseSleepReport(out),
  };
}

export type PodSleepAsk =
  | { verb: "sleep" }
  | { verb: "wake" }
  | { verb: "keep-awake"; seconds: number };

/** One person's own ask, on the host: `pod sleep`, `pod wake`, `pod keep-awake`. */
export function podSleepScript(
  paths: PodPaths,
  project: string,
  ask: PodSleepAsk,
): string {
  const q = shellQuote;
  // Kept awake is awake: one that sleeps already is started too.
  const words =
    ask.verb === "keep-awake"
      ? `keep ${q(project)} ${ask.seconds} && sh ${q(paths.sleep.script)} wake ${q(project)}`
      : `${ask.verb} ${q(project)}`;
  return `if [ ! -f ${q(paths.sleep.script)} ]; then echo "pod-sleep=off"; exit 0; fi
{ sh ${q(paths.sleep.script)} ${words}; } || { echo "pod-sleep=failed"; exit 0; }
echo "pod-sleep=ok"
sh ${q(paths.sleep.script)} report
`;
}

/** The host's answer to `podSleepScript`: the pod as it is now, or the reason it did not move. */
export function podSleepAnswer(
  output: string,
  project: string,
  ask: PodSleepAsk,
): PodSleepReport {
  const said = /^pod-sleep=(\w+)$/m.exec(output)?.[1];
  if (said === "off")
    throw new ActionNeededError(
      `pod ${ask.verb}: this host has no \`sync.sleep\` in effect; add it to the fleet file and run \`hq fleet sync\` (docs/fleet.md, "Pods that sleep")`,
    );
  const now = parseSleepReport(output).find((p) => p.pod === project);
  if (said !== "ok" || !now)
    throw new Error(
      `pod ${ask.verb}: the host could not do it for ${project}; \`hq fleet sleep\` shows its log`,
    );
  const want = ask.verb === "sleep" ? "asleep" : "awake";
  if (now.state !== want)
    throw new Error(
      `pod ${ask.verb}: ${project} is ${now.state}${now.state === "closed" ? " (its own network container is stopped too): `hq container provision` starts it" : `: ${now.log.at(-1) ?? "the host logged no reason"}`}`,
    );
  return now;
}
