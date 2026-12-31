// The HQ's skills as `hq mcp --skills` answers for them: the skills extension's methods, the resources they are
// made of, and the poll that tells who asked when what is served changes.
import {
  contents,
  listSkills,
  parseUri,
  readFile,
  readSkill,
  resourcesOf,
  type Skill,
} from "./skills.ts";
import {
  invalid,
  pageProblem,
  type Outcome,
  type RequestId,
} from "./protocol.ts";

/** Someone who asked to hear when the list changes; two with the same id are heard and ended apart. */
export interface Listener {
  readonly id: RequestId;
}

export class SkillResources {
  private readonly dir: string;
  private readonly pollMs: number;
  private readonly onChange: (listener: Listener) => void;
  private readonly log: (line: string) => void;
  /** Why a skill folder is left out, said once in the log. */
  private readonly reported = new Set<string>();
  private readonly listeners = new Set<Listener>();
  private poll: NodeJS.Timeout | null = null;

  constructor({
    dir,
    pollMs,
    onChange,
    log,
  }: {
    dir: string;
    pollMs: number;
    onChange: (listener: Listener) => void;
    log: (line: string) => void;
  }) {
    this.dir = dir;
    this.pollMs = pollMs;
    this.onChange = onChange;
    this.log = log;
  }

  /** The answer to a method of the skills extension or of resources, or null when it is none of them. */
  answer(method: string, params: Record<string, unknown>): Outcome | null {
    const { uri } = params;
    switch (method) {
      case "skills/list":
        return (
          pageProblem(params) ?? {
            result: { skills: this.current().map((s) => s.entry) },
          }
        );
      case "skills/get": {
        if (typeof uri !== "string")
          return invalid("Invalid params: uri must be a string");
        const at = parseUri(uri);
        const skill =
          at?.rel === "SKILL.md" ? readSkill(this.dir, at.name) : null;
        return !skill || skill.problem !== undefined
          ? invalid(`No skill is served at ${uri}`)
          : { result: { skill: skill.entry } };
      }
      case "resources/list":
        return (
          pageProblem(params) ?? {
            result: { resources: resourcesOf(this.current()) },
          }
        );
      case "resources/templates/list":
        return pageProblem(params) ?? { result: { resourceTemplates: [] } };
      case "resources/read": {
        if (typeof uri !== "string")
          return invalid("Invalid params: uri must be a string");
        const file = readFile(this.dir, uri);
        return file.problem !== undefined
          ? invalid(file.problem)
          : { result: { contents: [contents(uri, file.rel, file.bytes)] } };
      }
      default:
        return null;
    }
  }

  listen(listener: Listener): void {
    this.listeners.add(listener);
    this.poll ??= this.startPoll();
  }

  unlisten(listener: Listener): void {
    this.listeners.delete(listener);
    if (this.listeners.size === 0) this.stop();
  }

  stop(): void {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
  }

  private current(): Skill[] {
    const { skills, problems } = listSkills(this.dir);
    for (const p of problems)
      if (!this.reported.has(p)) {
        this.reported.add(p);
        this.log(`skill not served: ${p}`);
      }
    return skills;
  }

  /** What is served, as a whole: a file added, removed or changed in any skill makes it another. */
  private snapshot(): string {
    return JSON.stringify(this.current().map((s) => s.entry));
  }

  private startPoll(): NodeJS.Timeout {
    let seen = this.snapshot();
    const poll = setInterval(() => {
      const now = this.snapshot();
      if (now === seen) return;
      seen = now;
      for (const listener of this.listeners) this.onChange(listener);
    }, this.pollMs);
    poll.unref();
    return poll;
  }
}
