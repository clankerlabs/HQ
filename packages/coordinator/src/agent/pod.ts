// The pod this runner is in, and the switch it offers.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { redactLine } from "./text.ts";

/** A dev container of the pod. */
interface Member {
  slug: string;
  name: string;
}

/** What the app shows of a pod: nothing else of its record leaves it. */
export interface Pod {
  project: string;
  /** Its public name. */
  hostname: string;
  /** The dev container the public name shows. */
  selected: string;
  members: Member[];
}

/**
 * The pod record every member mounts read-only (images/: /opt/factory/pod.json, rewritten in place by a switch;
 * /etc/factory/pod.json is the boot copy).
 */
export function podRecordPath(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const candidates = [
    env.FACTORY_POD_FILE,
    "/opt/factory/pod.json",
    path.join(env.FACTORY_STATE_DIR || "/etc/factory", "pod.json"),
  ];
  return candidates.find((f) => f && existsSync(f)) ?? null;
}

interface PodRecord {
  kind?: string;
  project?: string;
  selected?: string;
  pod?: { hostname?: string };
  repos?: (Partial<Member> & { kind?: string })[];
}

/** null when there is no readable record. */
export function readPod(file: string | null): Pod | null {
  if (!file) return null;
  let record: PodRecord | null;
  try {
    record = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (record?.kind !== "pod" || !Array.isArray(record.repos)) return null;
  return {
    project: record.project ?? "",
    hostname: record.pod?.hostname ?? "",
    selected: record.selected ?? "",
    members: record.repos.flatMap(({ kind, slug, name }) =>
      kind === "container" && slug && name ? [{ slug, name }] : [],
    ),
  };
}

/** The dev container a person names: by its whole slug, its name, or the slug's last part. */
function memberOf(pod: Pod, name: string): Member | null {
  const wanted = name.toLowerCase();
  return (
    pod.members.find((m) => {
      const slug = m.slug.toLowerCase();
      return [slug, m.name.toLowerCase(), slug.split("/").pop()].includes(
        wanted,
      );
    }) ?? null
  );
}

/** Runs the pod's own switch (images/bin/factory-select). */
function runSwitch(
  command: string,
  member: string,
): Promise<{ code: number; text: string }> {
  return new Promise((resolve) => {
    execFile(
      command,
      [member],
      { timeout: 60_000, maxBuffer: 64 * 1024 },
      (e, stdout, stderr) => {
        const failed = typeof e?.code === "number" ? e.code : 1;
        resolve({
          code: e ? failed : 0,
          text: `${stdout}${stderr}`.trim() || (e?.message ?? ""),
        });
      },
    );
  });
}

/** What `/select` says back, and whether it did what was asked. */
export interface Selected {
  ok: boolean;
  text: string;
}

/**
 * Switches what the pod's public name shows, or, without a name, says what it shows. Only the owner switches it: the
 * pod is theirs, and so is its dev URL.
 */
export async function selectMember(
  pod: Pod | null,
  {
    name,
    byOwner,
    owner,
    command,
    log,
  }: {
    name: string | undefined;
    byOwner: boolean;
    owner: string;
    command: string;
    log: (line: string) => void;
  },
): Promise<Selected> {
  if (!pod?.members.length)
    return {
      ok: false,
      text: "I am not running in a pod, so there is no dev URL to switch.",
    };
  const shown = pod.members.find((m) => m.slug === pod.selected);
  const list = pod.members
    .map((m) => `- \`${m.name}\`${m === shown ? " (shown now)" : ""}`)
    .join("\n");
  const where = pod.hostname ? `\`${pod.hostname}\`` : "The pod's dev URL";
  if (!name)
    return {
      ok: true,
      text: `${where} shows **${shown?.name ?? (pod.selected || "nothing yet")}**. The dev containers it can show:\n\n${list}\n\nSwitch with \`/select <name>\`.`,
    };
  if (!byOwner)
    return { ok: false, text: `Only ${owner} switches what ${where} shows.` };
  const member = memberOf(pod, name);
  if (!member)
    return {
      ok: false,
      text: `\`${name}\` is not a dev container of this pod. The ones it has:\n\n${list}`,
    };
  if (member === shown)
    return { ok: true, text: `${where} already shows **${member.name}**.` };
  const url = pod.hostname || "the dev URL";
  log(`switching ${url} to ${member.slug} (/select from ${owner})`);
  const { code, text } = await runSwitch(command, member.name);
  const detail = text ? `\n\n\`\`\`\n${redactLine(text)}\n\`\`\`` : "";
  if (code !== 0) {
    log(`switch to ${member.slug} failed (exit ${code})`);
    return {
      ok: false,
      text: `Could not switch ${where} to **${member.name}** (exit ${code}).${detail}`,
    };
  }
  log(`${url} now shows ${member.slug}`);
  return {
    ok: true,
    text: `${where} now shows **${member.name}** (and plain \`ssh\` on port 22 reaches it).${detail}`,
  };
}
