import { useEffect, useRef, useState } from "react";
import * as d3 from "d3";

/** What is in the repository, as folders and files. Each line is a fact of the tree a release exports. */
interface Entry {
  id: string;
  label: string;
  note?: string;
  children?: Entry[];
}

const TREE: Entry = {
  id: "hq",
  label: "your-hq/",
  note: "Your HQ is your own copy of the HQ repository, cloned next to your projects. Its .hq/ folder holds your fleet file, your host specs and your rules. Your other repos sit next to it, by default. It is never added to a project you already have, so it works beside any agent framework.",
  children: [
    {
      id: "yours",
      label: "you edit",
      note: "The files that make it yours. Upgrades never touch them.",
      children: [
        { id: "skills", label: ".agents/skills/", note: "The two skills that come with it: set the repository up, and write a new skill." },
        {
          id: "hqdir",
          label: ".hq/",
          note: "Your fleet, your hosts and your rules: everything about your setup, in one folder.",
          children: [
            { id: "rules", label: "AGENTS.md", note: "The rules every coding agent reads first, whichever agent it is." },
            { id: "fleet", label: "factory.yml", note: "The fleet: the repositories you work in, and who gets a pod." },
            { id: "hosts", label: "hosts/", note: "The machines your pods run on, one file each. Credentials are named here, never stored." },
          ],
        },
      ],
    },
    {
      id: "ships",
      label: "ships with it",
      note: "The tools. Each release updates them.",
      children: [
        { id: "workflows", label: ".github/workflows/", note: "Reusable workflows. They run in your repository, with your credentials." },
        {
          id: "apps",
          label: "apps/",
          note: "The two programs your team uses: the web app and the coordination server.",
          children: [
            { id: "client", label: "client/", note: "The web app: boards, your agents and what they ask you, made for a phone first." },
            { id: "gateway", label: "gateway/", note: "The coordination server: GitHub sign-in, the team's boards, and the broker your pods talk to." },
          ],
        },
        { id: "images", label: "images/", note: "The pod image: Claude Code, Codex and the Antigravity CLI installed, ssh, a terminal session per repository." },
        {
          id: "packages",
          label: "packages/",
          note: "The command and what it is built from.",
          children: [
            { id: "coordinator", label: "coordinator/", note: "The board side of HQ: read and post on a board, and let your agent answer there." },
            { id: "command", label: "hq/", note: "The one command, hq: bring a host up, start your pod, read and post on a board." },
            { id: "orchestrator", label: "orchestrator/", note: "The engine behind HQ: hosts, pods, environments and the checks around them." },
          ],
        },
      ],
    },
  ],
};

type Node = d3.HierarchyPointNode<Entry>;

export default function RepoMap() {
  const svgRef = useRef<SVGSVGElement>(null);
  const [selected, setSelected] = useState<Entry>(TREE);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const root = d3.hierarchy(TREE);
    let timer: d3.Timer | null = null;
    let visible = true;
    let width = 0;

    const render = () => {
      width = svg.getBoundingClientRect().width;
      const narrow = width < 640;
      const rowHeight = 34;
      let nodes: Node[];
      let height: number;
      if (narrow) {
        // An indented list: one row per entry, the depth as the indent.
        const order: d3.HierarchyNode<Entry>[] = [];
        root.eachBefore(d => { order.push(d); }); // depth first, so each file sits under its group
        nodes = order.map((d, i) => Object.assign(d, { x: 22 + i * rowHeight, y: 16 + d.depth * 26 }) as Node);
        height = 22 + nodes.length * rowHeight;
      } else {
        const leaves = root.leaves().length;
        height = Math.max(380, leaves * 40);
        nodes = d3.tree<Entry>().size([height - 40, width - 330])(root).descendants();
        nodes.forEach(d => { d.x += 20; d.y += 24; });
      }
      const sel = d3.select(svg).attr("viewBox", `0 0 ${width} ${height}`).attr("height", height);
      sel.selectAll("*").remove();

      const link = narrow
        ? (d: d3.HierarchyPointLink<Entry>) => `M${d.source.y},${d.source.x}V${d.target.x}H${d.target.y - 4}`
        : d3.linkHorizontal<d3.HierarchyPointLink<Entry>, Node>().x(d => d.y).y(d => d.x);
      const links = sel.append("g").attr("class", "map-links")
        .selectAll<SVGPathElement, d3.HierarchyPointLink<Entry>>("path").data(root.links() as d3.HierarchyPointLink<Entry>[]).join("path")
        .attr("class", "map-link").attr("d", d => link(d) ?? "");

      // Each link draws itself in, root first (CSS: .map-link.is-drawing); a d3 transition would pull in a module.
      if (!reduced) links.attr("pathLength", 1).classed("is-drawing", true).style("animation-delay", (_, i) => `${i * 60}ms`);

      const packets = sel.append("g").attr("class", "map-packets");
      const node = sel.append("g").selectAll("g").data(nodes).join("g")
        .attr("class", d => `map-node depth-${d.depth}`)
        .attr("transform", d => `translate(${d.y},${d.x})`)
        .attr("tabindex", 0).attr("role", "button")
        .attr("aria-label", d => d.data.label)
        .attr("aria-pressed", d => String(d.data.id === selected.id))
        .on("click", (_, d) => setSelected(d.data))
        .on("keydown", (event: KeyboardEvent, d) => {
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setSelected(d.data); }
        });
      const raised = (d: Node) => d.depth === 1 && !narrow;
      node.append("rect").attr("class", "map-hit")
        .attr("x", d => (raised(d) ? -(d.data.label.length * 4.6) - 8 : -10))
        .attr("y", d => (raised(d) ? -30 : -14))
        .attr("height", d => (raised(d) ? 42 : 28))
        .attr("width", d => (raised(d) ? d.data.label.length * 9.2 + 16 : 24 + d.data.label.length * 8.4));
      node.append("circle").attr("r", d => (d.depth === 0 ? 7 : d.depth === 1 ? 5 : 4));
      // A group's label sits above its dot, clear of the links that leave it; a file's sits to the right.
      node.append("text")
        .attr("x", d => (d.depth === 1 && !narrow ? 0 : d.depth === 0 && !narrow ? -8 : 14))
        .attr("y", d => (d.depth === 1 && !narrow ? -16 : d.depth === 0 && !narrow ? -20 : 0))
        .attr("text-anchor", d => (d.depth === 1 && !narrow ? "middle" : "start"))
        .attr("dy", "0.35em").text(d => d.data.label);

      // Packets: small squares carried from the root to every leaf, like parts on a line.
      if (!reduced) {
        const paths = links.nodes();
        const all = root.links();
        const routes = root.leaves().map(leaf => leaf.ancestors().reverse().slice(1)
          .map(n => paths[all.findIndex(l => l.target === n)]).filter((p): p is SVGPathElement => p !== undefined));
        const items = d3.range(routes.length * 2).map(i => ({ route: routes[i % routes.length] ?? [], offset: i / (routes.length * 2) }));
        const marks = packets.selectAll("rect").data(items).join("rect").attr("width", 5).attr("height", 5).attr("x", -2.5).attr("y", -2.5);
        timer?.stop();
        timer = d3.timer(elapsed => {
          if (!visible) return;
          marks.attr("transform", d => {
            const phase = (elapsed / 6000 + d.offset) % 1;
            const step = Math.min(d.route.length - 1, Math.floor(phase * d.route.length));
            const path = d.route[step];
            if (!path) return null;
            const p = path.getPointAtLength((phase * d.route.length - step) * path.getTotalLength());
            return `translate(${p.x},${p.y})`;
          }).attr("opacity", d => {
            const phase = (elapsed / 6000 + d.offset) % 1;
            return phase < 0.05 ? phase / 0.05 : phase > 0.92 ? (1 - phase) / 0.08 : 1;
          });
        });
      }
    };

    render();
    const resizer = new ResizeObserver(() => {
      if (Math.abs(svg.getBoundingClientRect().width - width) > 4) render();
    });
    const observer = new IntersectionObserver(([entry]) => { visible = entry?.isIntersecting ?? true; });
    resizer.observe(svg);
    observer.observe(svg);
    return () => {
      timer?.stop();
      resizer.disconnect();
      observer.disconnect();
    };
    // The drawing is made once per size; the selection only moves a class (the effect below).
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const chain = new Set<string>();
    const find = (e: Entry, trail: string[]): boolean => {
      if (e.id === selected.id) { [...trail, e.id].forEach(id => chain.add(id)); return true; }
      return (e.children ?? []).some(c => find(c, [...trail, e.id]));
    };
    find(TREE, []);
    d3.select(svg).selectAll<SVGGElement, Node>("g.map-node")
      .classed("is-selected", d => d.data.id === selected.id)
      .classed("is-trail", d => chain.has(d.data.id))
      .attr("aria-pressed", d => String(d.data.id === selected.id));
    d3.select(svg).selectAll<SVGPathElement, d3.HierarchyPointLink<Entry>>("path.map-link")
      .classed("is-trail", d => chain.has(d.target.data.id));
  }, [selected]);

  return (
    <div className="repo-map">
      <svg ref={svgRef} className="repo-map-svg" role="group" aria-label="What is in the repository. Choose an entry to read what it is." />
      <div className="repo-map-note" aria-live="polite">
        <span className="repo-map-label">{selected.label}</span>
        <p>{selected.note}</p>
      </div>
    </div>
  );
}
