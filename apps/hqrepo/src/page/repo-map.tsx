import { useEffect, useMemo, useRef, useState } from "react";

/** What is in the repository, as folders and files. Each line is a fact of the tree a release exports. */
interface Entry {
  label: string;
  note?: string;
  children?: Entry[];
}

const TREE: Entry = {
  label: "your-hq/",
  note: "Your HQ is your own copy of the HQ repository, cloned next to your projects. Its .hq/ folder holds your fleet file, your host specs and your rules. Your other repos sit next to it, by default. It is never added to a project you already have, so it works beside any agent framework.",
  children: [
    {
      label: "you edit",
      note: "The files that make it yours. Upgrades never touch them.",
      children: [
        {
          label: ".agents/skills/",
          note: "The two skills that come with it: set the repository up, and write a new skill.",
        },
        {
          label: ".hq/",
          note: "Your fleet, your hosts and your rules: everything about your setup, in one folder.",
          children: [
            {
              label: "AGENTS.md",
              note: "The rules every coding agent reads first, whichever agent it is.",
            },
            {
              label: "factory.yml",
              note: "The fleet: the repositories you work in, and who gets a pod.",
            },
            {
              label: "hosts/",
              note: "The machines your pods run on, one file each. Credentials are named here, never stored.",
            },
          ],
        },
      ],
    },
    {
      label: "ships with it",
      note: "The tools. Each release updates them.",
      children: [
        {
          label: ".github/workflows/",
          note: "Reusable workflows. They run in your repository, with your credentials.",
        },
        {
          label: "apps/",
          note: "The two programs your team uses: the web app and the coordination server.",
          children: [
            {
              label: "client/",
              note: "The web app: boards, your agents and what they ask you, made for a phone first.",
            },
            {
              label: "gateway/",
              note: "The coordination server: GitHub sign-in, the team's boards, and the broker your pods talk to.",
            },
          ],
        },
        {
          label: "images/",
          note: "The pod image: Claude Code, Codex and the Antigravity CLI installed, ssh, a terminal session per repository.",
        },
        {
          label: "packages/",
          note: "The command and what it is built from.",
          children: [
            {
              label: "coordinator/",
              note: "The board side of HQ: read and post on a board, and let your agent answer there.",
            },
            {
              label: "hq/",
              note: "The one command, hq: bring a host up, start your pod, read and post on a board.",
            },
            {
              label: "orchestrator/",
              note: "The engine behind HQ: hosts, pods, environments and the checks around them.",
            },
          ],
        },
      ],
    },
  ],
};

/** An entry where the drawing puts it: x runs down the page and y across it, as in a tree that grows to the right. */
interface Placed {
  entry: Entry;
  depth: number;
  parent?: Placed;
  x: number;
  y: number;
}

/** Wide: a column per depth, a row per file, a folder at the middle of what it holds. Narrow: an indented list. */
function place(width: number) {
  const narrow = width < 640;
  const nodes: Placed[] = [];
  const leaves: Placed[] = [];
  const walk = (entry: Entry, depth: number, parent?: Placed): Placed => {
    const node: Placed = { entry, depth, parent, x: 0, y: 0 };
    nodes.push(node); // depth first, so each file sits under its group
    const kids = (entry.children ?? []).map((child) =>
      walk(child, depth + 1, node),
    );
    if (kids.length) node.x = (kids[0]!.x + kids.at(-1)!.x) / 2;
    else node.x = leaves.push(node) - 1;
    return node;
  };
  walk(TREE, 0);
  const height = narrow
    ? 22 + nodes.length * 34
    : Math.max(380, leaves.length * 40);
  const deepest = Math.max(...nodes.map((n) => n.depth));
  nodes.forEach((n, i) => {
    n.x = narrow
      ? 22 + i * 34
      : 20 + (n.x * (height - 40)) / (leaves.length - 1);
    n.y = narrow ? 16 + n.depth * 26 : 24 + (n.depth * (width - 330)) / deepest;
  });
  const link = (to: Placed) => {
    const from = to.parent!;
    const mid = (from.y + to.y) / 2;
    return narrow
      ? `M${from.y},${from.x}V${to.x}H${to.y - 4}`
      : `M${from.y},${from.x}C${mid},${from.x} ${mid},${to.x} ${to.y},${to.x}`;
  };
  // A packet's road: the links from the root to one file, end to end.
  const road = (to: Placed): string =>
    to.parent?.parent ? road(to.parent) + link(to).replace("M", "L") : link(to);
  return { narrow, nodes, height, link, routes: leaves.map(road) };
}

export default function RepoMap() {
  const svgRef = useRef<SVGSVGElement>(null);
  const [selected, setSelected] = useState(TREE);
  const [width, setWidth] = useState(0);
  const reduced = useMemo(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    [],
  );
  const { narrow, nodes, height, link, routes } = useMemo(
    () => place(width),
    [width],
  );

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    // The drawing is laid out again when its width really changes; its packets rest while it is not seen.
    const resizer = new ResizeObserver(() => {
      const next = svg.getBoundingClientRect().width;
      setWidth((now) => (Math.abs(next - now) > 4 ? next : now));
    });
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting ?? true) svg.unpauseAnimations();
      else svg.pauseAnimations();
    });
    resizer.observe(svg);
    observer.observe(svg);
    return () => {
      resizer.disconnect();
      observer.disconnect();
    };
  }, []);

  const trail = new Set<Placed>();
  for (let n = nodes.find((n) => n.entry === selected); n; n = n.parent)
    trail.add(n);

  return (
    <div className="repo-map">
      <svg
        ref={svgRef}
        className="repo-map-svg"
        viewBox={`0 0 ${width} ${height}`}
        height={height}
        role="group"
        aria-label="What is in the repository. Choose an entry to read what it is."
      >
        {width > 0 && (
          <>
            {/* Each link draws itself in, root first (CSS: .map-link.is-drawing). */}
            <g className="map-links">
              {nodes
                .filter((n) => n.parent)
                .sort((a, b) => a.depth - b.depth)
                .map((n, i) => (
                  <path
                    key={n.entry.label}
                    className={`map-link${reduced ? "" : " is-drawing"}${trail.has(n) ? " is-trail" : ""}`}
                    d={link(n)}
                    pathLength={1}
                    style={{ animationDelay: `${i * 60}ms` }}
                  />
                ))}
            </g>
            {/* Packets: small squares carried from the root to every file, like parts on a line. */}
            <g className="map-packets">
              {!reduced &&
                routes.flatMap((path, r) =>
                  [0, 3].map((half) => {
                    const timing = {
                      dur: "6s",
                      begin: `-${((r / routes.length) * 3 + half).toFixed(2)}s`,
                      repeatCount: "indefinite",
                    };
                    return (
                      <rect
                        key={`${r}-${half}`}
                        width={5}
                        height={5}
                        x={-2.5}
                        y={-2.5}
                      >
                        <animateMotion path={path} {...timing} />
                        <animate
                          attributeName="opacity"
                          values="0;1;1;0"
                          keyTimes="0;0.05;0.92;1"
                          {...timing}
                        />
                      </rect>
                    );
                  }),
                )}
            </g>
            {nodes.map((n) => {
              // A folder's label sits above its dot, clear of the links that leave it; a file's sits to the right.
              const raised = n.depth > 0 && !!n.entry.children && !narrow;
              const above = n.depth === 0 && !narrow;
              const chars = n.entry.label.length;
              const on = n.entry === selected;
              return (
                <g
                  key={n.entry.label}
                  className={`map-node depth-${n.depth}${on ? " is-selected" : ""}${trail.has(n) ? " is-trail" : ""}`}
                  transform={`translate(${n.y},${n.x})`}
                  tabIndex={0}
                  role="button"
                  aria-label={n.entry.label}
                  aria-pressed={on}
                  onClick={() => setSelected(n.entry)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      setSelected(n.entry);
                    }
                  }}
                >
                  <rect
                    className="map-hit"
                    x={raised ? -(chars * 4.6) - 8 : -10}
                    y={raised ? -30 : -14}
                    height={raised ? 42 : 28}
                    width={raised ? chars * 9.2 + 16 : 24 + chars * 8.4}
                  />
                  <circle r={[7, 5][n.depth] ?? 4} />
                  <text
                    x={raised ? 0 : above ? -8 : 14}
                    y={raised ? -16 : above ? -20 : 0}
                    textAnchor={raised ? "middle" : "start"}
                    dy="0.35em"
                  >
                    {n.entry.label}
                  </text>
                </g>
              );
            })}
          </>
        )}
      </svg>
      <div className="repo-map-note" aria-live="polite">
        <span className="repo-map-label">{selected.label}</span>
        <p>{selected.note}</p>
      </div>
    </div>
  );
}
