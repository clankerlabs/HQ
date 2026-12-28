import { EGRESS_BUNDLE_NAMES } from "../pod/egress.js";
import { z } from "zod";

/**
 * The ONE place that decides what text may flow from a file somebody else
 * writes into something the engine GENERATES: a root shell script on the host,
 * a compose file, a Traefik rule, an sshd fragment, an env file.
 *
 * A fleet member's `.devcontainer/devcontainer.json` is written by whoever can
 * push to the tracked branch of that repository, and the host owner's host
 * runs what the engine makes of it. So every schema field that reaches a
 * generated file is one of these types (or a pattern in this file's style),
 * the refusal says which characters are allowed, and the generators still
 * quote every value (`shellQuote`, the Traefik quoting function in
 * `container/routes.ts`): the schema is the first fence, the quoting is the
 * second, and neither is trusted to be the only one.
 */

/** True when `s` holds a control character (NUL, a line break, a tab, DEL …). */
export function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

// ── git ─────────────────────────────────────────────────────────────────────

/**
 * A branch or tag name: git's own rules (`git check-ref-format`) reduced to
 * what is safe in a shell word and a URL — letters, digits and `. _ - / + @`,
 * not starting with `-`, `/` or `.`, no `..`, `//`, `@{`, `.lock` component or
 * trailing `/` or `.`. A name that starts with `-` would be an option to git.
 */
export const GIT_REF_PATTERN =
  /^(?![-/.])(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock(?:\/|$))(?!.*[/.]$)[A-Za-z0-9._/+@-]{1,255}$/;
const GIT_REF_MESSAGE =
  "a branch or tag name: letters, digits and `. _ - / + @` only (no spaces, quotes, `$`, backticks, `;` or `..`, and not starting with `-`)";
export const GitRef = z.string().regex(GIT_REF_PATTERN, GIT_REF_MESSAGE);

/**
 * A clone URL: `https://host/path`, `ssh://[user@]host[:port]/path` or the scp
 * form `git@host:owner/name`. URL characters only — no quote, `$`, backtick,
 * `;`, space or control character.
 */
const URL_PATH_CHARS = "[A-Za-z0-9._~%+@/-]*";
const GIT_REMOTE_PATTERN = new RegExp(
  `^(?:https://[A-Za-z0-9.-]+(?::[0-9]{1,5})?${URL_PATH_CHARS}|ssh://(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+(?::[0-9]{1,5})?${URL_PATH_CHARS}|git@[A-Za-z0-9.-]+:[A-Za-z0-9._~%+@/-]+)$`,
);
export const GitRemoteUrl = z
  .string()
  .max(2048)
  .regex(
    GIT_REMOTE_PATTERN,
    "an `https://`, `ssh://` or `git@host:owner/name` clone URL (URL characters only)",
  );

/** An https URL: URL characters only (so no quote, `$`, backtick, `;` or blank can be in it). */
const HTTPS_URL_PATTERN =
  /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?[A-Za-z0-9._~%+@:/?=&,#-]*$/;
export const HttpsUrl = z
  .string()
  .max(2048)
  .regex(
    HTTPS_URL_PATTERN,
    "an https:// URL made of URL characters only (letters, digits and `. _ ~ % + @ : / ? = & , # -`)",
  );

/** An OAuth scope token: letters, digits and `: . _ / -`. */
export const OAuthScope = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/,
    "a scope such as `library:read` (letters, digits and `: . _ / -`)",
  );

// ── URL paths, routes ───────────────────────────────────────────────────────

/**
 * A URL path or path prefix: starts with `/`, then URL characters only
 * (letters, digits and `. _ ~ % + @ : / ? = & , -`). The characters a shell
 * or a Traefik rule treats as syntax — blanks, quotes, `$`, backticks, `;`,
 * `(`, `)`, `*`, `!`, `<`, `>`, `|`, `\`, `#` — are not URL characters here.
 */
export const URL_PATH_PATTERN = /^\/[A-Za-z0-9._~%+@:/?=&,-]*$/;
export const URL_PATH_MESSAGE =
  "a URL path starting with `/`, made of URL characters only (letters, digits and `. _ ~ % + @ : / ? = & , -`; no blanks, quotes, `$`, backticks, `;` or parentheses)";
export const UrlPath = z
  .string()
  .max(512)
  .regex(URL_PATH_PATTERN, URL_PATH_MESSAGE);

/**
 * A Go regular expression for a Traefik `PathRegexp(...)`. It is written
 * between backticks in the rule, so a backtick (which would close the string
 * and let the author continue the rule) and every control character are
 * refused; the rest of Go's syntax is allowed.
 */
export const PathRegexp = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => !s.includes("`"), {
    message:
      "a path regexp cannot contain a backtick: the rule writes it between backticks, so one would end the pattern and let the file add rules of its own",
  })
  .refine((s) => !hasControl(s), {
    message: "a path regexp cannot contain a control character or a newline",
  });

/**
 * ONE quoting function for Traefik rule arguments. A token that holds a
 * backtick or a control character cannot be written into a rule, so this
 * throws instead of quoting it: the schema refuses those values first, and
 * this keeps the generator from ever depending on that alone.
 */
export function traefikToken(value: string): string {
  if (value.includes("`") || hasControl(value))
    throw new Error(
      `refusing to write ${JSON.stringify(value.slice(0, 60))} into a Traefik rule: it holds a backtick or a control character`,
    );
  return `\`${value}\``;
}

// ── names ───────────────────────────────────────────────────────────────────

/**
 * An image reference (`registry/path:tag@sha256:…`): the container-image
 * grammar reduced to letters, digits and `. _ - / :` and one `@sha256:` digest.
 */
const IMAGE_REF_PATTERN =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?::[0-9]{1,5})?\/)?[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/;
export const ImageRef = z
  .string()
  .max(512)
  .regex(
    IMAGE_REF_PATTERN,
    "an image reference such as `ghcr.io/owner/name:tag` or `…@sha256:<digest>` (letters, digits and `. _ - / :` only)",
  );

/** A value for the env file: any text, but one line and no NUL. */
export const EnvValue = z
  .string()
  .refine((s) => !s.includes("\0") && !s.includes("\r") && !s.includes("\n"), {
    message: "an env value is one line: no newline, carriage return or NUL",
  });

/** A one-line free-text label (a hook's display name, a commit identity): no control character. */
export const OneLine = z
  .string()
  .max(512)
  .refine((s) => !hasControl(s), {
    message: "one line of text: no newline or other control character",
  });

/** A repo-relative file path or glob: no leading `/`, no `..` segment, no control character, no quote, `$`, backtick or `;`. */
const RELATIVE_PATH_PATTERN =
  /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._~%+@:/*?[\]{},=-]+$/;
export const RelativePath = z
  .string()
  .min(1)
  .max(512)
  .regex(
    RELATIVE_PATH_PATTERN,
    "a path relative to the repository (letters, digits and `. _ ~ % + @ : / * ? [ ] { } , = -`; no `..`, no leading `/`, no quote, `$`, backtick or `;`)",
  );

/**
 * A domain (`api.example.com`) or a subdomain glob (`*.example.com`): what the
 * egress proxy's allow-list and a secret's hosts are written in.
 */
const EGRESS_DOMAIN_PATTERN =
  /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
export const EgressDomain = z
  .string()
  .max(253)
  .regex(
    EGRESS_DOMAIN_PATTERN,
    "a domain (`api.example.com`) or a subdomain glob (`*.example.com`)",
  );

/**
 * An entry of an allow list: a domain, a subdomain glob, or the name of one of the engine's named
 * lists (pod/egress.ts `EGRESS_BUNDLES`), which stands for every domain it holds.
 */
export const EgressAllowEntry = z
  .string()
  .max(253)
  .regex(
    new RegExp(
      `^(?:${EGRESS_BUNDLE_NAMES.join("|")})$|${EGRESS_DOMAIN_PATTERN.source}`,
    ),
    `a domain (\`api.example.com\`), a subdomain glob (\`*.example.com\`) or a named list (${EGRESS_BUNDLE_NAMES.map((n) => `\`${n}\``).join(", ")})`,
  );

/**
 * The registry name of an image that exists only on the machine that built it (`localhost/…`, with no
 * port: `localhost:5000` is a registry like any other). Docker reads a first component of `localhost`
 * as a registry, so a pull of such an image never leaves the machine.
 */
const MACHINE_REGISTRY = "localhost";

/**
 * The registry host an image reference is pulled from (`docker.io` when it names none). As Docker
 * reads it: the first component is a registry only when another follows it, so `traefik:v3@sha256:…`
 * is Docker Hub's and its `:` is the tag's.
 */
export function registryHost(imageRef: string): string {
  const parts = imageRef.split("/");
  if (parts.length === 1) return "docker.io";
  const first = parts[0]!;
  return first.includes(".") ||
    first.includes(":") ||
    first === MACHINE_REGISTRY
    ? first
    : "docker.io";
}

/** An image built on this machine (`hq host images`): never pulled, only run. */
export function isMachineImage(imageRef: string): boolean {
  return registryHost(imageRef) === MACHINE_REGISTRY;
}

// ── a worker command (the fleet file's `agents.workers`) ────────────────────

/** A plain file path relative to a repository: no leading `/`, no `..` segment, no glob, blank, quote, `$`, backtick or `;`. */
const REPO_FILE_PATTERN =
  /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._+@/-]+$/;
export const RepoFilePath = z
  .string()
  .min(1)
  .max(512)
  .regex(
    REPO_FILE_PATTERN,
    "a file path relative to the repository (letters, digits and `. _ + @ / -`; no `..`, no leading `/`)",
  );

/**
 * The two substitution slots of a worker's argument list, and the only two:
 * `{prompt}` is the composed prompt's text, `{promptFile}` the absolute path
 * of the file that holds it.
 */
const WORKER_SLOTS = ["prompt", "promptFile"] as const;
export type WorkerSlot = (typeof WORKER_SLOTS)[number];

/** A slot as it is written: `{name}`. Braces around anything else (`{"a":1}`, `{}`) are ordinary text. */
const SLOT_SHAPE = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

/** The slots an argument names, in order (known or not). */
function workerSlots(arg: string): string[] {
  return [...arg.matchAll(SLOT_SHAPE)].map((m) => m[1]!);
}

/**
 * Fills a worker argument's slots in ONE pass, so a prompt whose own text
 * holds `{promptFile}` is never substituted a second time.
 */
export function fillWorkerSlots(
  arg: string,
  values: Readonly<Record<WorkerSlot, string>>,
): string {
  return arg.replace(SLOT_SHAPE, (whole, name: string) =>
    (WORKER_SLOTS as readonly string[]).includes(name)
      ? values[name as WorkerSlot]
      : whole,
  );
}

/**
 * The program a worker runs: a bare name found on the PATH or a path to it.
 * Letters, digits and `. _ + @ / -` only, not starting with `-`: no blank,
 * quote, `$`, backtick, `;`, `|`, `&`, brace or other character a shell would
 * read. The engine never hands it to a shell; this keeps anything that copies
 * the list into a script from doing so by accident.
 */
const WORKER_COMMAND_PATTERN = /^(?!-)[A-Za-z0-9._+@/-]+$/;
const WORKER_COMMAND_MESSAGE =
  "the command is a program name or a path to one: letters, digits and `. _ + @ / -` only (no blanks, quotes, `$`, backticks, `;`, `|`, `&` or braces, and not starting with `-`); its arguments are the list's other items";

/**
 * A worker: an ARGUMENT LIST, never a shell string. The first item is the
 * program, the rest its arguments, each one argument however many blanks it
 * holds. No item holds a control character or a line break, the only slots
 * are `{prompt}` and `{promptFile}`, and at least one argument names one of
 * them (a worker that is never given its prompt has nothing to do).
 */
export const WorkerArgv = z
  .array(z.string().min(1).max(4096))
  .min(2, {
    message:
      "a worker is an argument list: the program, then its arguments, one of which names `{prompt}` or `{promptFile}`",
  })
  .max(64)
  .superRefine((argv, ctx) => {
    argv.forEach((arg, i) => {
      if (hasControl(arg))
        ctx.addIssue({
          code: "custom",
          path: [i],
          message:
            "an argument cannot hold a control character or a line break",
        });
    });
    const command = argv[0];
    if (command !== undefined && !WORKER_COMMAND_PATTERN.test(command))
      ctx.addIssue({
        code: "custom",
        path: [0],
        message: WORKER_COMMAND_MESSAGE,
      });
    let filled = false;
    argv.slice(1).forEach((arg, i) => {
      for (const slot of workerSlots(arg)) {
        if ((WORKER_SLOTS as readonly string[]).includes(slot)) filled = true;
        else
          ctx.addIssue({
            code: "custom",
            path: [i + 1],
            message: `unknown slot \`{${slot}}\`: the only slots are \`{prompt}\` (the prompt's text) and \`{promptFile}\` (the path of the file that holds it)`,
          });
      }
    });
    if (!filled)
      ctx.addIssue({
        code: "custom",
        message:
          "no argument names `{prompt}` or `{promptFile}`: the worker would never be given its prompt",
      });
  });
