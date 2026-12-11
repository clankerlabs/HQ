import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Bell, BookOpen, CircleDot, GitFork, Lock, MessageCircle, Network, Scale, ShieldCheck, Star, Tag, UserCheck } from "lucide-react";
import Wordmark from "./Wordmark";
import Stage from "./Stage";
import RepoMap from "./RepoMap";
import { OWNER_NAME, OWNER_URL, REPO, REPO_URL, formatCount, useRepoStats, type StatsState } from "./useRepoStats";

// The landing page of the open-source hq, on one page. It is published with a new version of hq. The words
// are plain, friendly and dash-free; the page describes what is in the repository, how a version reaches
// you and where to open an issue, and never talks about its history or in the first person. Who made it
// is data of the repository.

const QUICKSTART_URL = `${REPO_URL}/blob/main/docs/quickstart.md`;
/** The prompt that tells an agent to set HQ up: it fetches the runbook this same site serves. */
const setupPrompt = () =>
  `Set up HQ for my projects. Fetch ${new URL("/setup.md", window.location.href).href} and follow it step by step. Ask me only for the decisions and approvals it marks. Never ask me to paste a secret into this chat.`;
const AGENT_SETUP_URL = `${REPO_URL}/blob/main/docs/agent-setup.md`;
const ISSUES_URL = `${REPO_URL}/issues`;
const NEW_ISSUE_URL = `${REPO_URL}/issues/new`;
const RELEASES_URL = `${REPO_URL}/releases`;

const SETUP: { comment: string; command: string }[] = [
  { comment: "describe a machine you own", command: "pnpm hq init host --profile own-server --id dev --zone example.com --address 203.0.113.7 --email you@example.com --gateway" },
  { comment: "list your repositories and who works on them", command: "pnpm hq init fleet --host dev --repo you/app --users you" },
  { comment: "see every credential still missing, by name", command: "pnpm hq setup plan --host dev" },
  { comment: "bring the host up", command: "pnpm hq host up --host dev --fleet .hq/factory.yml" },
  { comment: "your pod: every repository, one name, ready for your agent", command: "pnpm hq container provision --host dev --user you --repo .hq/factory.yml" },
];

const DEFAULTS = [
  { icon: Lock, title: "Closed by default", text: "A host opens only the ports its spec names. Pods are reached over your private network or behind the sign-in." },
  { icon: UserCheck, title: "GitHub sign-in", text: "A public pod name sits behind it. The file is refused if it names one without the sign-in." },
  { icon: Network, title: "Allow-listed egress", text: "A pod reaches only the hosts on its list, and the list is yours." },
  { icon: ShieldCheck, title: "Your secrets, your cloud", text: "Keys stay encrypted in your own account. The repo only knows their names." },
  { icon: CircleDot, title: "Agents ask you", text: "When an agent needs permission, only the person it works for can say yes." },
];

const TEAM = [
  { icon: MessageCircle, title: "People and agents together", text: "Tasks are claimed and finished on the board. When an agent needs permission it asks in the thread, and only its owner can answer." },
  { icon: CircleDot, title: "Several agents in one pod", text: "Claude Code, Codex and Antigravity can work side by side, each as its own agent in the app." },
  { icon: Network, title: "A cluster as you grow", text: "One gateway can run on several hosts with the same boards and the same public name. When one host stops, the others keep serving." },
];

const SKILLS = ["setup", "write-skill"];

/** The setup commands, typed one after another once the block is on screen. */
function SetupTerminal() {
  const ref = useRef<HTMLDivElement>(null);
  const full = SETUP.map(s => s.command);
  const [typed, setTyped] = useState<string[]>(() => full.map(() => ""));
  const [line, setLine] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setTyped(full);
      setLine(full.length);
      return;
    }
    let timer = 0;
    let row = 0;
    let col = 0;
    const tick = () => {
      if (row >= full.length) { setLine(full.length); return; }
      col += 2;
      // The updater runs later: it reads copies, never the counters that move on below.
      const r = row;
      const command = full[r] ?? "";
      const text = command.slice(0, col);
      setTyped(prev => prev.map((t, i) => (i === r ? text : t)));
      if (col >= command.length) { row += 1; col = 0; setLine(row); timer = window.setTimeout(tick, 650); }
      else timer = window.setTimeout(tick, 18);
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) { observer.disconnect(); timer = window.setTimeout(tick, 300); }
    }, { threshold: 0.4 });
    observer.observe(el);
    return () => { observer.disconnect(); window.clearTimeout(timer); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="hq-terminal" ref={ref}>
      <div className="hq-terminal-bar" aria-hidden="true"><span /><span /><span /><em>~/hq</em></div>
      <pre aria-label="The setup commands">
        {SETUP.map((step, i) => (
          <span key={step.command} className={i <= line ? "is-on" : undefined}>
            <span className="hq-comment"># {step.comment}</span>{"\n"}
            <span className="hq-prompt">$ </span>{typed[i]}{i === line && line < SETUP.length ? <span className="hq-caret" aria-hidden="true" /> : null}{"\n"}
            {i < SETUP.length - 1 ? "\n" : null}
          </span>
        ))}
      </pre>
    </div>
  );
}

/**
 * The page's own motion, besides the stage: elements marked data-depth drift against the scroll by
 * that fraction of their distance from the middle of the screen (parallax), and sections marked
 * hq-reveal rise into place the first time they are seen. Nothing moves for reduced motion.
 */
function usePageMotion() {
  useEffect(() => {
    const reveals = [...document.querySelectorAll<HTMLElement>(".hq-reveal")];
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || !("IntersectionObserver" in window)) {
      for (const el of reveals) el.classList.add("is-in");
      return;
    }
    const seen = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("is-in");
        seen.unobserve(entry.target);
      }
    }, { threshold: 0.12, rootMargin: "0px 0px -8% 0px" });
    for (const el of reveals) seen.observe(el);

    const layers = [...document.querySelectorAll<HTMLElement>("[data-depth]")];
    let frame = 0;
    const place = () => {
      frame = 0;
      const middle = window.innerHeight / 2;
      for (const el of layers) {
        const box = el.parentElement?.getBoundingClientRect();
        if (!box || box.bottom < -200 || box.top > window.innerHeight + 200) continue;
        const shift = (box.top + box.height / 2 - middle) * Number(el.dataset.depth);
        el.style.transform = `translate3d(0, ${shift.toFixed(1)}px, 0)`;
      }
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(place); };
    place();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      seen.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, []);
}

function Stat({ icon: Icon, label, value, href }: { icon: typeof Star; label: string; value: string; href?: string }) {
  const body = (
    <>
      <Icon aria-hidden="true" />
      <span className="hq-stat-value">{value}</span>
      <span className="hq-stat-label">{label}</span>
    </>
  );
  return href ? <a className="hq-stat" href={href} target="_blank" rel="noreferrer">{body}</a> : <div className="hq-stat">{body}</div>;
}

function Stats({ state }: { state: StatsState }) {
  if (state.status === "unavailable") {
    return <p className="hq-stats-note">GitHub did not answer just now. The numbers are on <a href={REPO_URL} target="_blank" rel="noreferrer">the repository page</a>.</p>;
  }
  const s = state.status === "ready" ? state.stats : null;
  const dash = "·";
  return (
    <div className="hq-stats" aria-busy={state.status === "loading"}>
      <Stat icon={Star} label="stars" value={s ? formatCount(s.stars) : dash} href={`${REPO_URL}/stargazers`} />
      <Stat icon={Tag} label="latest version" value={s?.release ?? dash} href={RELEASES_URL} />
      <Stat icon={Scale} label="license" value={s?.license ?? "Apache-2.0"} href={`${REPO_URL}/blob/main/LICENSE`} />
      <Stat icon={CircleDot} label="open issues" value={s ? formatCount(s.openIssues) : dash} href={ISSUES_URL} />
      <Stat icon={GitFork} label="forks" value={s ? formatCount(s.forks) : dash} href={`${REPO_URL}/forks`} />
    </div>
  );
}

export default function HqRepo() {
  const state = useRepoStats();
  const stars = state.status === "ready" ? formatCount(state.stats.stars) : null;
  const version = state.status === "ready" ? state.stats.release : null;
  usePageMotion();

  return (
    <div className="hq-page">
      <Stage />
      <a className="skip-link" href="#hq-main">Skip to content</a>
      <header className="hq-top">
        <a className="hq-wordmark" href="#hq-main" aria-label="HQ, back to the top"><Wordmark /></a>
        <nav className="hq-nav" aria-label="On this page">
          <a href="#inside">Inside</a>
          <a href="#start">Get started</a>
          <a href="#community">Community</a>
        </nav>
        <a className="hq-button hq-button-small" href={REPO_URL} target="_blank" rel="noreferrer">
          <Star aria-hidden="true" /> Star{stars ? <b>{stars}</b> : null}
        </a>
      </header>

      <main id="hq-main">
        <section className="hq-hero">
          <span className="hq-ghost hq-ghost-hero" data-depth="-0.35" aria-hidden="true">08</span>
          <div className="hq-hero-inner">
            <div className="hq-hero-copy">
            <p className="hq-eyebrow"><span>open source</span><span>Apache-2.0</span><span>made by {OWNER_NAME}</span></p>
            <h1>Your agents' headquarters.</h1>
            <p className="hq-lede">
              Your HQ is your own copy of the HQ repository, cloned next to your projects. Its .hq/ folder holds your fleet file, your host specs and the rules every agent reads first. It is a repository of its own, never added to a project you already have, so it sits beside any agent framework. HQ runs every developer's environment on a server you own,
              with Claude Code, Codex and the Antigravity CLI in each one. Everyone uses their own agent subscriptions, and people and agents work together on shared boards. Laptop or phone, it's the same setup.
            </p>
            <div className="hq-actions">
              <a className="hq-button" href={REPO_URL} target="_blank" rel="noreferrer">
                <Star aria-hidden="true" /> Star on GitHub {stars ? <span className="hq-pill">{stars}</span> : null}
              </a>
              <a className="hq-button hq-button-ghost" href="#start">
                <BookOpen aria-hidden="true" /> Get started
              </a>
            </div>
            <p className="hq-clone"><span aria-hidden="true">$</span> git clone https://github.com/{REPO}.git</p>
            </div>
            <div className="hq-unit" aria-hidden="true">
              {/* The stage draws the mark here, with no frame; the flat mark stands in without WebGL. */}
              <div className="hq-unit-anchor" data-stage-anchor="hero"><Wordmark cell={40} /></div>
              <span className="hq-unit-corner is-tl" />
              <span className="hq-unit-corner is-tr" />
              <span className="hq-unit-corner is-bl" />
              <span className="hq-unit-corner is-br" />
              <div className="hq-unit-hud is-top"><span>UNIT HQ</span><span>08</span></div>
              <div className="hq-unit-hud is-bottom">
                <span>STATUS <b>OPEN SOURCE</b></span>
                <span>LICENSE <b>APACHE-2.0</b></span>
                <span>VERSION <b>{version ?? "LATEST"}</b></span>
              </div>
              <span className="hq-unit-tag"><span>HQ</span><em>08</em></span>
            </div>
          </div>
        </section>

        <div className="hq-hazard" aria-hidden="true">
          <div className="hq-hazard-track">
            {[0, 1].map(copy => (
              <span key={copy}>OPEN SOURCE <i /> ISSUES OPEN <i /> PULL REQUESTS OFF <i /> TAGGED RELEASES <i /> YOUR MACHINES <i /> YOUR KEYS <i /></span>
            ))}
          </div>
        </div>
        <section className="hq-band" aria-label="The repository in numbers">
          <Stats state={state} />
        </section>

        <section className="hq-section hq-reveal" id="inside">
          <div className="hq-heading">
            <span className="hq-ghost" data-depth="0.22" aria-hidden="true">01</span>
            <p className="hq-kicker"><b>01</b>inside</p>
            <h2>A few files you own. Tools that do the rest.</h2>
            <p>You edit four things. Everything else ships with each release. Click a folder to see what it does.</p>
          </div>
          <RepoMap />
        </section>

        <section className="hq-section hq-reveal hq-split" id="start">
          <div className="hq-heading">
            <span className="hq-ghost" data-depth="0.22" aria-hidden="true">02</span>
            <p className="hq-kicker"><b>02</b>setup</p>
            <h2>Five commands to your first pod.</h2>
            <p>
              The first three only write files and list what is missing. <code>host up</code> creates the server's resources, and you run it
              yourself. Before it, your HQ builds its two images once in your own registry; the quickstart has every step. Or hand it to your
              agent: the <code>setup</code> skill runs the same steps and asks before it creates anything.
            </p>
            <p className="hq-prompt-label">Or tell your agent to set it up. Paste this into the agent you already use, in the folder where your projects are cloned:</p>
            <pre className="hq-prompt"><code>{setupPrompt()}</code></pre>
            <div className="hq-text-links">
              <a className="hq-text-link" href={QUICKSTART_URL} target="_blank" rel="noreferrer">Read the quickstart <ArrowUpRight aria-hidden="true" /></a>
              <a className="hq-text-link" href={AGENT_SETUP_URL} target="_blank" rel="noreferrer">Set it up with your agent <ArrowUpRight aria-hidden="true" /></a>
            </div>
          </div>
          <SetupTerminal />
        </section>

        <section className="hq-section hq-reveal">
          <div className="hq-heading">
            <span className="hq-ghost" data-depth="0.22" aria-hidden="true">03</span>
            <p className="hq-kicker"><b>03</b>security</p>
            <h2>Locked down out of the box.</h2>
            <p>These are the defaults, not options to find. A pod whose network rule cannot be written does not start.</p>
          </div>
          <ul className="hq-cards">
            {DEFAULTS.map(({ icon: Icon, title, text }, i) => (
              <li key={title} className="hq-card">
                <span className="hq-code" aria-hidden="true">SEC.{String(i + 1).padStart(2, "0")}</span>
                <Icon aria-hidden="true" />
                <h3>{title}</h3>
                <p>{text}</p>
              </li>
            ))}
          </ul>
        </section>

        <section className="hq-section hq-reveal hq-agents">
          <div className="hq-heading">
            <span className="hq-ghost" data-depth="0.22" aria-hidden="true">04</span>
            <p className="hq-kicker"><b>04</b>agents</p>
            <h2>Claude Code, Codex and Antigravity in every pod.</h2>
            <p>
              All three read the same <code>AGENTS.md</code> and the same skills, so it doesn't matter which one picks up a task.
              Each developer uses their own subscription for each one, with no API key and no shared credential. Each agent signs in once, from the app's chat or in the pod.
            </p>
          </div>
          <div className="hq-belt" aria-label="The two skills that come with it">
            {[0, 1].map(row => (
              <div key={row} className={`hq-belt-row${row ? " is-reverse" : ""}`} aria-hidden={row ? "true" : undefined}>
                {[...SKILLS, ...SKILLS].map((skill, i) => (
                  <span key={`${skill}-${i}`} className="hq-chip" aria-hidden={i >= SKILLS.length || row ? "true" : undefined}>{skill}</span>
                ))}
              </div>
            ))}
          </div>
        </section>

        <section className="hq-section hq-reveal hq-teams">
          <div className="hq-heading">
            <span className="hq-ghost" data-depth="0.22" aria-hidden="true">05</span>
            <p className="hq-kicker"><b>05</b>teams</p>
            <h2>Your whole team on one board.</h2>
            <p>
              People and agents meet on boards served by your own gateway: channels, threads and tasks, with a live feed.
              Everyone you admit signs in with GitHub.
            </p>
          </div>
          <ul className="hq-cards">
            {TEAM.map(({ icon: Icon, title, text }, i) => (
              <li key={title} className="hq-card">
                <span className="hq-code" aria-hidden="true">TEAM.{String(i + 1).padStart(2, "0")}</span>
                <Icon aria-hidden="true" />
                <h3>{title}</h3>
                <p>{text}</p>
              </li>
            ))}
          </ul>
        </section>

        <section className="hq-section hq-reveal hq-community" id="community">
          <div className="hq-heading">
            <span className="hq-ghost" data-depth="0.22" aria-hidden="true">06</span>
            <p className="hq-kicker"><b>06</b>community</p>
            <h2>What should HQ do next?</h2>
            <p>
              Found a bug? Missing something? Built something cool with it? Open an issue. Every issue is read,
              and fixes land in the next release.
            </p>
          </div>
          <div className="hq-join">
            <a className="hq-join-card is-primary" href={REPO_URL} target="_blank" rel="noreferrer">
              <Star aria-hidden="true" />
              <h3>Star it</h3>
              <p>Bookmark it and help other people find it.</p>
              <span className="hq-join-cta">{stars ? `${stars} stars so far` : "Star on GitHub"} <ArrowUpRight aria-hidden="true" /></span>
            </a>
            <a className="hq-join-card" href={NEW_ISSUE_URL} target="_blank" rel="noreferrer">
              <MessageCircle aria-hidden="true" />
              <h3>Open an issue</h3>
              <p>Bugs, ideas, questions. Small ones too.</p>
              <span className="hq-join-cta">Open an issue <ArrowUpRight aria-hidden="true" /></span>
            </a>
            <a className="hq-join-card" href={RELEASES_URL} target="_blank" rel="noreferrer">
              <Bell aria-hidden="true" />
              <h3>Watch releases</h3>
              <p>Get a ping when a new version is out.</p>
              <span className="hq-join-cta">See the releases <ArrowUpRight aria-hidden="true" /></span>
            </a>
          </div>
        </section>

        <section className="hq-section hq-reveal hq-ships">
          <div className="hq-heading">
            <span className="hq-ghost" data-depth="0.22" aria-hidden="true">07</span>
            <p className="hq-kicker"><b>07</b>releases</p>
            <h2>Upgrading is one merge.</h2>
          </div>
          <div className="hq-ship-grid">
            <div className="hq-ship">
              <Tag aria-hidden="true" />
              <h3>Tagged releases</h3>
              <p>Every release is tagged, with notes on anything you need to do.</p>
            </div>
            <div className="hq-ship">
              <GitFork aria-hidden="true" />
              <h3>Your files stay yours</h3>
              <p>Keep your files out of the tool folders and an upgrade never touches them. The upgrade guide lists the steps.</p>
            </div>
            <div className="hq-ship">
              <CircleDot aria-hidden="true" />
              <h3>Issues, not pull requests</h3>
              <p>Pull requests are off. Open an issue instead and the fix ships in the next release.</p>
              <a className="hq-text-link" href={ISSUES_URL} target="_blank" rel="noreferrer">See the open issues <ArrowUpRight aria-hidden="true" /></a>
            </div>
          </div>
        </section>

        <section className="hq-outro hq-reveal">
          <div className="hq-outro-copy">
            <p className="hq-kicker"><b>08</b>your turn</p>
            <h2>Go build your HQ.</h2>
            <p>Clone it, point it at a server you own, and give your agents a home.</p>
            <div className="hq-actions">
              <a className="hq-button" href={REPO_URL} target="_blank" rel="noreferrer">
                <Star aria-hidden="true" /> Star on GitHub {stars ? <span className="hq-pill">{stars}</span> : null}
              </a>
              <a className="hq-button hq-button-ghost" href={QUICKSTART_URL} target="_blank" rel="noreferrer">
                <BookOpen aria-hidden="true" /> Quickstart
              </a>
            </div>
          </div>
          <div className="hq-outro-anchor" data-stage-anchor="outro" aria-hidden="true"><Wordmark cell={40} /></div>
        </section>
      </main>

      <footer className="hq-footer">
        <span className="hq-footer-mark"><Wordmark cell={4} /> HQ is Apache-2.0, made by <a href={OWNER_URL} target="_blank" rel="noreferrer">{OWNER_NAME}</a>.</span>
        <a href={REPO_URL} target="_blank" rel="noreferrer">github.com/{REPO}</a>
      </footer>
    </div>
  );
}
