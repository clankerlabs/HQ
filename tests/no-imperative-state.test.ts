import * as fs from "node:fs";
import * as path from "node:path";

/**
 * EVERYTHING THE STACK CAN DECLARE IS DECLARED THERE. A shell script the engine renders may still exec into a
 * container, read logs, wait for readiness or check a machine; what it may not do anew is DECLARE state
 * the stack could hold: start a container (`docker run`, `compose … up`), make a network or a volume,
 * or write a file on the host. Those are resources of a stage (`runtime/compose/`: the Docker provider
 * for containers, networks, volumes and images, the Command provider for a host file, each re-run when
 * its content changes), so a preview lists them and a removal takes them away.
 *
 * The scripts that still declare state are a ceiling per file, and the ceiling only comes down: a new
 * file with one of these lines fails, a file that gains one fails, and a file that loses one asks for
 * its ceiling to be lowered in the same change. What remains is the server's converge (over ssh) and the
 * multi-member pod, which move to stages next.
 */
const SRC = path.resolve(__dirname, "..", "packages", "orchestrator", "src");

/**
 * The runtime's own programs: there a write is the body of a Command resource the stage holds
 * (`runtime/compose/`), or, for `runtime/in-place/`, the whole runtime: a sandbox has no stack to
 * declare into (the sandbox is the machine), so its runtime is the script the platform runs, and the
 * files it writes are the lines this test counts elsewhere.
 */
const DECLARED = [
  path.join("runtime", "compose") + path.sep,
  path.join("runtime", "in-place") + path.sep,
];

const PATTERNS: [string, RegExp][] = [
  ["docker run", /\bdocker run\b/],
  ["docker network create", /\bdocker network create\b/],
  ["docker volume create", /\bdocker volume create\b/],
  ["compose up", /\bup -d\b/],
  ["a host file written", /\bcat > |> "\$(?:DIR|GW_NEXT)\/|\btee (?:-a )?\//],
];

/** Lines that declare state, per file, today. Lower a number when a file loses one; never raise it. */
const CEILING: Record<string, number> = {
  // checkpoint, volume copy and gateway data: `docker run --rm` tool containers that stream a volume's bytes
  // (nothing they start outlives the command) and the volumes a restore fills from that stream. A stage
  // cannot declare either: the contents arrive over the wire, not from a definition.
  "container/checkpoint.ts": 6,
  "container/volume-copy.ts": 6,
  "host/gateway-data.ts": 1,
  // The one `heredoc` of the provision's files, moved out of lifecycle.ts (5 became 4 there and 1 here).
  "container/script-text.ts": 1,
  "container/lifecycle.ts": 4,
  "container/verify.ts": 1,
  "host/cloud-init.ts": 2,
  "host/converge.ts": 15,
  "host/host-firewall.ts": 5,
  "host/signed-images.ts": 1,
  "providers/ingress/caddy.ts": 2,
  "providers/ingress/cloudflare-tunnel.ts": 2,
  "providers/ingress/index.ts": 1,
  // The tailnet device is a converge-script container beside Traefik, as the two ingress providers above are.
  "providers/ingress/tailnet.ts": 3,
  "schema/customizations.ts": 1,
};

function walk(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
    );
}

const isComment = (line: string) => /^\s*(\/\/|\*|\/\*)/.test(line);

function declaring(file: string): string[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => !isComment(l))
    .filter((l) => PATTERNS.some(([, re]) => re.test(l)));
}

describe("no new imperative state in the engine's scripts", () => {
  const counts = new Map<string, number>();
  for (const f of walk(SRC)) {
    const rel = path.relative(SRC, f);
    if (DECLARED.some((d) => rel.startsWith(d))) continue;
    if (!/\.(ts|sh|bash)$/.test(rel)) continue;
    const n = declaring(f).length;
    if (n) counts.set(rel.split(path.sep).join("/"), n);
  }

  it("no file declares state the stack could hold beyond its ceiling", () => {
    const over = [...counts]
      .filter(([rel, n]) => n > (CEILING[rel] ?? 0))
      .map(
        ([rel, n]) =>
          `${rel}: ${n} line(s) that start a container, make a network or volume, or write a host file (ceiling ${CEILING[rel] ?? 0}); declare it as a resource of a stage (runtime/compose/) instead`,
      );
    expect(over).toEqual([]);
  });

  it("a ceiling comes down with the lines it counted", () => {
    const stale = Object.entries(CEILING)
      .filter(([rel, n]) => (counts.get(rel) ?? 0) < n)
      .map(
        ([rel, n]) =>
          `${rel}: ceiling ${n}, now ${counts.get(rel) ?? 0}: lower it`,
      );
    expect(stale).toEqual([]);
  });

  it("recognises each kind of line it refuses", () => {
    for (const line of [
      "docker run -d --name x img",
      "docker network create front",
      "docker volume create data",
      "${compose} up -d --remove-orphans",
      'cat > "$DIR/traefik.yml" <<EOF',
      'printf x > "$DIR/token"',
      "tee /etc/thing.conf",
    ])
      expect(PATTERNS.some(([, re]) => re.test(line))).toBe(true);
    for (const line of [
      "docker exec -i c sh",
      "docker logs c",
      "docker inspect c",
      "docker ps -a",
    ])
      expect(PATTERNS.some(([, re]) => re.test(line))).toBe(false);
  });
});
