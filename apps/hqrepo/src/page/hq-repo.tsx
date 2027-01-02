import {
  useEffect,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  ArrowUpRight,
  Bell,
  BookOpen,
  Check,
  CircleDot,
  Copy,
  GitFork,
  Lock,
  MessageCircle,
  Network,
  Scale,
  ShieldCheck,
  Star,
  Tag,
  UserCheck,
} from "lucide-react";
import Wordmark from "./wordmark.tsx";
import Stage from "./stage.tsx";
import RepoMap from "./repo-map.tsx";
import {
  DELAY_MS,
  WAITING,
  nextTyping,
  position,
  type Typing,
  type TypingEvent,
} from "./setup-typing-lifecycle.ts";
import {
  OWNER_NAME,
  OWNER_URL,
  REPO,
  REPO_URL,
  formatCount,
  useRepoStats,
  type StatsState,
} from "./use-repo-stats.ts";

// The install command, the one way in, shown once, on one line with a copy button at its right end. On a narrow screen the line scrolls sideways
// instead of breaking, so the command reads as one command; the button copies it either way.
function InstallLine() {
  const command = `curl -fsSL ${new URL("/install.sh", __SITE_ORIGIN__ || window.location.href).href} | sh`;
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      // No clipboard (an old browser or an insecure origin): the command stays selectable.
    }
  };
  return (
    <div className="hq-install" id="install">
      <code>
        <span aria-hidden="true">$</span> {command}
      </code>
      <button
        type="button"
        className="hq-install-copy"
        onClick={copy}
        aria-label={copied ? "Copied" : "Copy the install command"}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </button>
      <span className="hq-sr" role="status">
        {copied ? "Copied" : ""}
      </span>
    </div>
  );
}

// The landing page of the open-source hq, on one page. It is published with a new version of hq. The words
// are plain, friendly and dash-free; the page describes what is in the repository, how a version reaches
// you and where to open an issue, and never talks about its history or in the first person. Who made it
// is data of the repository.

const QUICKSTART_URL = `${REPO_URL}/blob/main/docs/quickstart.md`;
declare const __SITE_ORIGIN__: string;
/**
 * The prompt that tells an agent to set HQ up: it fetches the runbook this same site serves. The address is the
 * one the release build was told (STATIC_SITE_BASE_URL), never the address the page was opened on: a copy of this
 * page served from anywhere else must not be able to name its own host in a prompt that this page's authors
 * wrote. A local build has none and uses the address it was opened on.
 */
const setupPrompt = () =>
  `Set up HQ for my projects. Fetch ${new URL("/setup.md", __SITE_ORIGIN__ || window.location.href).href} and follow it step by step. Show me each command that creates, deletes or stores anything, and wait for my yes before you run it. Never ask me to paste a secret into this chat.`;
const AGENT_SETUP_URL = `${REPO_URL}/blob/main/docs/agent-setup.md`;
const GROWING_URL = `${REPO_URL}/blob/main/docs/growing.md`;
const HOST_IT_URL = `${REPO_URL}/blob/main/docs/integrations.md#run-one-on-your-host`;
const ISSUES_URL = `${REPO_URL}/issues`;
const NEW_ISSUE_URL = `${REPO_URL}/issues/new`;
const RELEASES_URL = `${REPO_URL}/releases`;

type Step = { comment: string; command: string };

/**
 * Where the host runs, and the five commands for each. A server you own is the path that has run live; one a
 * Terraform folder declares and this machine are the alternatives. How far each has run is in docs/stability.md, not on this page. Each command of
 * this machine is the quickstart's, word for word, with a login and a repository filled in.
 */
const HOSTS: { id: string; label: string; note: string; steps: Step[] }[] = [
  {
    id: "server",
    label: "Your server",
    note: "A server you own, a DNS zone and the sign-in. Before host up, your HQ builds its two images once in your own registry.",
    steps: [
      {
        comment:
          "describe a machine you own, your repositories and who works on them",
        command:
          "hq setup host --profile ssh --host dev --zone example.com --address 203.0.113.7 --email you@example.com --gateway --repo you/app --users you",
      },
      {
        comment:
          "go on: every credential still missing, by name, then the plan",
        command: "hq setup host --host dev",
      },
      {
        comment: "say yes to exactly the plan you read",
        command: "hq setup host --host dev --approve <digest>",
      },
      {
        comment: "bring the host up",
        command: "hq host up --host dev --fleet .hq/factory.yml",
      },
      {
        comment: "your pod: every repository, one name, ready for your agent",
        command:
          "hq container provision --host dev --user you --repo .hq/factory.yml",
      },
    ],
  },
  {
    id: "terraform",
    label: "Terraform",
    note: "The folder you run terraform apply in stays yours, state included: HQ reads the server's address from an output and applies nothing. With no folder named, it looks for one in your repositories. Other outputs can reach your pods as secrets.",
    steps: [
      {
        comment:
          "name the folder that declares the server, your repositories and who works on them",
        command:
          "hq setup host --profile ssh --host dev --zone example.com --terraform ../infra --email you@example.com --gateway --repo you/app --users you",
      },
      {
        comment:
          "go on: every credential still missing, by name, then the plan",
        command: "hq setup host --host dev",
      },
      {
        comment: "say yes to exactly the plan you read",
        command: "hq setup host --host dev --approve <digest>",
      },
      {
        comment: "bring the host up",
        command: "hq host up --host dev --fleet .hq/factory.yml",
      },
      {
        comment: "your pod: every repository, one name, ready for your agent",
        command:
          "hq container provision --host dev --user you --repo .hq/factory.yml",
      },
    ],
  },
  {
    id: "docker",
    label: "This machine",
    note: "No server, no zone and no token. On Linux with Docker Engine, the machine builds its image itself and answers only on localhost, for you alone. You get one container of a public repository, with no sign-in.",
    steps: [
      {
        comment: "describe the machine you are at",
        command: "hq init host --profile docker",
      },
      {
        comment: "build the base image here, with no registry",
        command: "hq host images --host local",
      },
      {
        comment: "bring the host up on localhost",
        command: "hq host up --host local",
      },
      {
        comment: "a container of one public repository",
        command:
          "hq container provision --host local --user you --repo ../app/.devcontainer/devcontainer.json",
      },
      {
        comment: "open a shell in it",
        command:
          "hq container shell --host local --user you --repo ../app/.devcontainer/devcontainer.json",
      },
    ],
  },
];

/** The four steps a person grows through, with the names every page uses (docs/growing.md, `hq help`). */
const PATH = [
  {
    icon: BookOpen,
    title: "One repository",
    get: "One script that sets up its cloud agent sessions: tools, database, environment and dependencies. Claude Code can run it by itself as a session starts. A dev container you already have is used as it is.",
    need: "a repository on GitHub.",
    command: "hq setup repo",
  },
  {
    icon: Network,
    title: "Several repositories",
    get: "One session sees them all, with one set of rules, every skill and one check across them.",
    need: "your own copy of HQ, on GitHub.",
    command: "hq setup fleet",
  },
  {
    icon: ShieldCheck,
    title: "Your own server",
    get: "A pod that stays up when the session ends. Open it from a phone, a browser or your editor.",
    need: "a server, your Terraform or a cloud account, and a domain.",
    command: "hq setup host",
  },
  {
    icon: UserCheck,
    title: "Your team",
    get: "A pod for each person, and boards where people and agents share the work.",
    need: "the GitHub login of each person.",
    command: "hq team add",
  },
];

const DEFAULTS = [
  {
    icon: Lock,
    title: "Closed by default",
    text: "A host opens only the ports its spec names. Pods are reached over your private network or behind the sign-in.",
  },
  {
    icon: UserCheck,
    title: "GitHub sign-in",
    text: "A public pod name sits behind it. The file is refused if it names one without the sign-in.",
  },
  {
    icon: Network,
    title: "Allow-listed egress",
    text: "A pod reaches only the hosts on its list. When an agent needs one more, it asks, and you can allow it for an hour.",
  },
  {
    icon: ShieldCheck,
    title: "Your secrets, your cloud",
    text: "Keys stay encrypted in your own account, and the repo only knows their names. What agents sign in to is sealed on your server, never inside a pod.",
  },
  {
    icon: CircleDot,
    title: "Agents ask you",
    text: "When an agent needs permission, only the person it works for can say yes.",
  },
];

const TEAM = [
  {
    icon: MessageCircle,
    title: "People and agents together",
    text: "Tasks are claimed and finished on the board. An answer can come with a page: a report or a chart everyone there can open. When an agent needs permission it asks in the thread, and only its owner can answer.",
  },
  {
    icon: BookOpen,
    title: "Agents that know your team",
    text: "Your agent starts with what teammates asked theirs today and the facts your team noted down. Private channels stay private.",
  },
  {
    icon: Check,
    title: "Try it, then approve it",
    text: "Run a proposed change at your app's usual address, on a copy of the database. Stop it and everything is as it was.",
  },
  {
    icon: CircleDot,
    title: "Several agents in one pod",
    text: "Claude Code, Codex and Antigravity can work side by side, each as its own agent in the app.",
  },
  {
    icon: Network,
    title: "A cluster as you grow",
    text: "One gateway can run on several hosts with the same boards and the same public name. When one host stops, the others keep serving.",
  },
];

const JOIN = [
  {
    icon: Star,
    title: "Star it",
    text: "Bookmark it and help other people find it.",
    cta: "Star on GitHub",
    href: REPO_URL,
  },
  {
    icon: MessageCircle,
    title: "Open an issue",
    text: "Bugs, ideas, questions. Small ones too.",
    cta: "Open an issue",
    href: NEW_ISSUE_URL,
  },
  {
    icon: Bell,
    title: "Watch releases",
    text: "Get a ping when a new version is out.",
    cta: "See the releases",
    href: RELEASES_URL,
  },
];

const SHIPS = [
  {
    icon: Tag,
    title: "Tagged releases",
    text: "Every release is tagged, with notes on anything you need to do.",
  },
  {
    icon: GitFork,
    title: "Your files stay yours",
    text: "Keep your files out of the tool folders and an upgrade never touches them. The upgrade guide lists the steps.",
  },
  {
    icon: CircleDot,
    title: "Issues, not pull requests",
    text: "Pull requests are off. Open an issue instead and the fix ships in the next release.",
  },
];

const SKILLS = ["setup", "write-skill"];

/** The commands that type, in order: the first tab's. */
const TYPED_LENGTHS = HOSTS[0]!.steps.map((step) => step.command.length);
/** A move the machine refuses leaves the block as it is. */
const typingReducer = (state: Typing, event: TypingEvent): Typing => {
  const move = nextTyping(state, event, TYPED_LENGTHS);
  return move.ok ? move.state : state;
};

/**
 * The setup commands, typed one after another once the block is on screen. A tab picks where the host runs;
 * picking one stops the typing and shows its five commands whole (src/page/setup-typing-lifecycle.ts).
 */
function SetupTerminal() {
  const ref = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState(0);
  const [typing, send] = useReducer(typingReducer, WAITING);
  const steps = HOSTS[host]!.steps;
  const at = position(typing, steps.length);

  // On screen (or at once, for reduced motion) the typing starts; a pick ends it.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      return send("pick");
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          observer.disconnect();
          send("seen");
        }
      },
      { threshold: 0.4 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // One timer for the move being waited for: leaving the typing state (a pick) clears it.
  useEffect(() => {
    if (typing.phase !== "typing") return;
    const timer = window.setTimeout(() => send("tick"), DELAY_MS[typing.after]);
    return () => window.clearTimeout(timer);
  }, [typing]);

  const pick = (i: number) => {
    setHost(i);
    send("pick");
  };
  /** Arrow keys move between the tabs, as a tab list does. */
  const onKey = (event: KeyboardEvent) => {
    const step =
      event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (host + step + HOSTS.length) % HOSTS.length;
    pick(next);
    document.getElementById(`hq-host-${HOSTS[next]!.id}`)?.focus();
  };

  return (
    <div className="hq-terminal" ref={ref}>
      <div className="hq-terminal-bar">
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <div
          className="hq-tabs"
          role="tablist"
          aria-label="Where the host runs"
          onKeyDown={onKey}
        >
          {HOSTS.map((h, i) => (
            <button
              key={h.id}
              id={`hq-host-${h.id}`}
              type="button"
              role="tab"
              aria-selected={i === host}
              aria-controls="hq-setup-panel"
              tabIndex={i === host ? 0 : -1}
              onClick={() => pick(i)}
            >
              {h.label}
            </button>
          ))}
        </div>
      </div>
      <div
        id="hq-setup-panel"
        role="tabpanel"
        aria-labelledby={`hq-host-${HOSTS[host]!.id}`}
      >
        <pre aria-label="The setup commands">
          {steps.map((step, i) => (
            <span
              key={step.command}
              className={i <= at.row ? "is-on" : undefined}
            >
              <span className="hq-comment"># {step.comment}</span>
              {"\n"}
              <span className="hq-dollar">$ </span>
              {i < at.row
                ? step.command
                : i === at.row
                  ? step.command.slice(0, at.col)
                  : ""}
              {i === at.row ? (
                <span className="hq-caret" aria-hidden="true" />
              ) : null}
              {"\n"}
              {i < steps.length - 1 ? "\n" : null}
            </span>
          ))}
        </pre>
        <p className="hq-terminal-note">{HOSTS[host]!.note}</p>
      </div>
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
    if (
      window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
      !("IntersectionObserver" in window)
    ) {
      for (const el of reveals) el.classList.add("is-in");
      return;
    }
    const seen = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.add("is-in");
          seen.unobserve(entry.target);
        }
      },
      { threshold: 0.12, rootMargin: "0px 0px -8% 0px" },
    );
    for (const el of reveals) seen.observe(el);

    const layers = [...document.querySelectorAll<HTMLElement>("[data-depth]")];
    let frame = 0;
    const place = () => {
      frame = 0;
      const middle = window.innerHeight / 2;
      for (const el of layers) {
        const box = el.parentElement?.getBoundingClientRect();
        if (!box || box.bottom < -200 || box.top > window.innerHeight + 200)
          continue;
        const shift =
          (box.top + box.height / 2 - middle) * Number(el.dataset.depth);
        el.style.transform = `translate3d(0, ${shift.toFixed(1)}px, 0)`;
      }
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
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

function Stat({
  icon: Icon,
  label,
  value,
  href,
}: {
  icon: typeof Star;
  label: string;
  value: string;
  href: string;
}) {
  return (
    <a className="hq-stat" href={href} target="_blank" rel="noreferrer">
      <Icon aria-hidden="true" />
      <span className="hq-stat-value">{value}</span>
      <span className="hq-stat-label">{label}</span>
    </a>
  );
}

function Stats({ state }: { state: StatsState }) {
  if (state.status === "unavailable") {
    return (
      <p className="hq-stats-note">
        GitHub did not answer just now. The numbers are on{" "}
        <a href={REPO_URL} target="_blank" rel="noreferrer">
          the repository page
        </a>
        .
      </p>
    );
  }
  const s = state.status === "ready" ? state.stats : null;
  const dash = "·";
  return (
    <div className="hq-stats" aria-busy={state.status === "loading"}>
      <Stat
        icon={Star}
        label="stars"
        value={s ? formatCount(s.stars) : dash}
        href={`${REPO_URL}/stargazers`}
      />
      <Stat
        icon={Tag}
        label="latest version"
        value={s?.release ?? dash}
        href={RELEASES_URL}
      />
      <Stat
        icon={Scale}
        label="license"
        value={s?.license ?? "Apache-2.0"}
        href={`${REPO_URL}/blob/main/LICENSE`}
      />
      <Stat
        icon={CircleDot}
        label="open issues"
        value={s ? formatCount(s.openIssues) : dash}
        href={ISSUES_URL}
      />
      <Stat
        icon={GitFork}
        label="forks"
        value={s ? formatCount(s.forks) : dash}
        href={`${REPO_URL}/forks`}
      />
    </div>
  );
}

/** A section's heading: its number as a stencil behind and on the plate, the title, and what is said under it. */
function Heading({
  n,
  kicker,
  title,
  children,
}: {
  n: string;
  kicker: string;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="hq-heading">
      <span className="hq-ghost" data-depth="0.22" aria-hidden="true">
        {n}
      </span>
      <p className="hq-kicker">
        <b>{n}</b>
        {kicker}
      </p>
      <h2>{title}</h2>
      {children}
    </div>
  );
}

function Cards({ code, items }: { code: string; items: typeof DEFAULTS }) {
  return (
    <ul className="hq-cards">
      {items.map(({ icon: Icon, title, text }, i) => (
        <li key={title} className="hq-card">
          <span className="hq-code" aria-hidden="true">
            {code}.{String(i + 1).padStart(2, "0")}
          </span>
          <Icon aria-hidden="true" />
          <h3>{title}</h3>
          <p>{text}</p>
        </li>
      ))}
    </ul>
  );
}

export default function HqRepo() {
  const state = useRepoStats();
  const stars =
    state.status === "ready" ? formatCount(state.stats.stars) : null;
  const version = state.status === "ready" ? state.stats.release : null;
  usePageMotion();
  const starButton = (
    <a className="hq-button" href={REPO_URL} target="_blank" rel="noreferrer">
      <Star aria-hidden="true" /> Star on GitHub{" "}
      {stars ? <span className="hq-pill">{stars}</span> : null}
    </a>
  );

  return (
    <div className="hq-page">
      <Stage />
      <a className="skip-link" href="#hq-main">
        Skip to content
      </a>
      <header className="hq-top">
        <a
          className="hq-wordmark"
          href="#hq-main"
          aria-label="HQ, back to the top"
        >
          <Wordmark />
        </a>
        <nav className="hq-nav" aria-label="On this page">
          <a href="#path">Get started</a>
          <a href="#inside">Inside</a>
          <a href="#start">Your server</a>
          <a href="#community">Community</a>
        </nav>
        <a
          className="hq-button hq-button-small"
          href={REPO_URL}
          target="_blank"
          rel="noreferrer"
        >
          <Star aria-hidden="true" /> Star{stars ? <b>{stars}</b> : null}
        </a>
      </header>

      <main id="hq-main">
        <section className="hq-hero">
          <span
            className="hq-ghost hq-ghost-hero"
            data-depth="-0.35"
            aria-hidden="true"
          >
            08
          </span>
          <div className="hq-hero-inner">
            <div className="hq-hero-copy">
              <p className="hq-eyebrow">
                <span>open source</span>
                <span>Apache-2.0</span>
                <span>made by {OWNER_NAME}</span>
              </p>
              <h1>Your agents' headquarters.</h1>
              <p className="hq-lede">
                Dev environments on your own servers, with Claude Code, Codex
                and the Antigravity CLI in each one. Everyone uses their own
                agent subscriptions, and people and agents work together on
                shared boards. Start alone, with one repository.
              </p>
              <div className="hq-actions">
                {starButton}
                <a className="hq-button hq-button-ghost" href="#path">
                  <BookOpen aria-hidden="true" /> Get started
                </a>
              </div>
              <InstallLine />
            </div>
            <div className="hq-unit" aria-hidden="true">
              {/* The stage draws the mark here, with no frame; the flat mark stands in without WebGL. */}
              <div className="hq-unit-anchor" data-stage-anchor="hero">
                <Wordmark cell={40} />
              </div>
              {["tl", "tr", "bl", "br"].map((corner) => (
                <span key={corner} className={`hq-unit-corner is-${corner}`} />
              ))}
              <div className="hq-unit-hud is-top">
                <span>UNIT HQ</span>
                <span>08</span>
              </div>
              <div className="hq-unit-hud is-bottom">
                <span>
                  STATUS <b>OPEN SOURCE</b>
                </span>
                <span>
                  LICENSE <b>APACHE-2.0</b>
                </span>
                <span>
                  VERSION <b>{version ?? "LATEST"}</b>
                </span>
              </div>
              <span className="hq-unit-tag">
                <span>HQ</span>
                <em>08</em>
              </span>
            </div>
          </div>
        </section>

        <div className="hq-hazard" aria-hidden="true">
          <div className="hq-hazard-track">
            {[0, 1].map((copy) => (
              <span key={copy}>
                OPEN SOURCE <i /> ISSUES OPEN <i /> PULL REQUESTS OFF <i />{" "}
                TAGGED RELEASES <i /> YOUR MACHINES <i /> YOUR KEYS <i />
              </span>
            ))}
          </div>
        </div>
        <section className="hq-band" aria-label="The repository in numbers">
          <Stats state={state} />
        </section>

        <section className="hq-section hq-reveal" id="path">
          <Heading
            n="01"
            kicker="get started"
            title="Start with one repository. Grow when you need to."
          >
            <p>
              Install <code>hq</code> first, with{" "}
              <a href="#install">the one line at the top</a>. Then there are
              four steps, and each one is useful by itself. Every command shows
              what it would do before it does it, and <code>hq status</code>{" "}
              says where you are and what comes next.
            </p>
          </Heading>
          <ol className="hq-cards hq-path">
            {PATH.map(({ icon: Icon, title, get, need, command }, i) => (
              <li key={title} className="hq-card">
                <span className="hq-code" aria-hidden="true">
                  STEP.{String(i + 1).padStart(2, "0")}
                </span>
                <Icon aria-hidden="true" />
                <h3>{title}</h3>
                <p>{get}</p>
                <p className="hq-need">
                  <b>You need</b> {need}
                </p>
                <code>{command}</code>
              </li>
            ))}
          </ol>
          <div className="hq-text-links">
            <a
              className="hq-text-link"
              href={GROWING_URL}
              target="_blank"
              rel="noreferrer"
            >
              Read the whole path <ArrowUpRight aria-hidden="true" />
            </a>
          </div>
        </section>

        <section className="hq-section hq-reveal" id="inside">
          <Heading
            n="02"
            kicker="inside"
            title="A few files you own. Tools that do the rest."
          >
            <p>
              You edit four things. Everything else ships with each release.
              Click a folder to see what it does.
            </p>
          </Heading>
          <RepoMap />
        </section>

        <section className="hq-section hq-reveal hq-split" id="start">
          <Heading
            n="03"
            kicker="your server"
            title="Five commands to your first pod."
          >
            <p>
              This is step 3 in detail. Pick where the host runs: a server you
              own, one your Terraform declares, or this machine to try it first.
              On a server, the first three only write files, list what is
              missing and take your yes to the plan. <code>host up</code>{" "}
              creates the server's resources, and you run it yourself. The
              quickstart has every step. Or hand it to your agent: the{" "}
              <code>setup</code> skill runs the same steps and asks before it
              creates anything. Connectors and their automations are{" "}
              <a href={HOST_IT_URL} target="_blank" rel="noreferrer">
                a few more lines in the host's file
              </a>
              .
            </p>
            <p className="hq-prompt-label">
              Or tell your agent to set it up. Paste this into the agent you
              already use, in the folder where your projects are cloned:
            </p>
            <pre className="hq-prompt">
              <code>{setupPrompt()}</code>
            </pre>
            <div className="hq-text-links">
              <a
                className="hq-text-link"
                href={QUICKSTART_URL}
                target="_blank"
                rel="noreferrer"
              >
                Read the quickstart <ArrowUpRight aria-hidden="true" />
              </a>
              <a
                className="hq-text-link"
                href={AGENT_SETUP_URL}
                target="_blank"
                rel="noreferrer"
              >
                Set it up with your agent <ArrowUpRight aria-hidden="true" />
              </a>
            </div>
          </Heading>
          <SetupTerminal />
        </section>

        <section className="hq-section hq-reveal">
          <Heading n="04" kicker="security" title="Locked down out of the box.">
            <p>
              These are the defaults, not options to find. A pod whose network
              rule cannot be written does not start.
            </p>
          </Heading>
          <Cards code="SEC" items={DEFAULTS} />
        </section>

        <section className="hq-section hq-reveal hq-agents">
          <Heading
            n="05"
            kicker="agents"
            title="Claude Code, Codex and Antigravity in every pod."
          >
            <p>
              All three read the same <code>AGENTS.md</code> and the same
              skills, so it doesn't matter which one picks up a task. Each
              developer uses their own subscription for each one, with no API
              key and no shared credential. Each agent signs in once, from the
              app's chat or in the pod.
            </p>
          </Heading>
          <div
            className="hq-belt"
            aria-label="The two skills that come with it"
          >
            {[0, 1].map((row) => (
              <div
                key={row}
                className={`hq-belt-row${row ? " is-reverse" : ""}`}
                aria-hidden={row ? "true" : undefined}
              >
                {[...SKILLS, ...SKILLS].map((skill, i) => (
                  <span
                    key={`${skill}-${i}`}
                    className="hq-chip"
                    aria-hidden={i >= SKILLS.length || row ? "true" : undefined}
                  >
                    {skill}
                  </span>
                ))}
              </div>
            ))}
          </div>
        </section>

        <section className="hq-section hq-reveal hq-teams">
          <Heading n="06" kicker="teams" title="Your whole team on one board.">
            <p>
              People and agents meet on boards served by your own gateway:
              channels, threads and tasks, with a live feed. Everyone you admit
              signs in with GitHub. Share one channel with another HQ by a link,
              and stop whenever you want.
            </p>
          </Heading>
          <Cards code="TEAM" items={TEAM} />
        </section>

        <section className="hq-section hq-reveal hq-community" id="community">
          <Heading n="07" kicker="community" title="What should HQ do next?">
            <p>
              Found a bug? Missing something? Built something cool with it? Open
              an issue. Every issue is read, and fixes land in the next release.
            </p>
          </Heading>
          <div className="hq-join">
            {JOIN.map(({ icon: Icon, title, text, cta, href }, i) => (
              <a
                key={title}
                className={`hq-join-card${i ? "" : " is-primary"}`}
                href={href}
                target="_blank"
                rel="noreferrer"
              >
                <Icon aria-hidden="true" />
                <h3>{title}</h3>
                <p>{text}</p>
                <span className="hq-join-cta">
                  {!i && stars ? `${stars} stars so far` : cta}{" "}
                  <ArrowUpRight aria-hidden="true" />
                </span>
              </a>
            ))}
          </div>
        </section>

        <section className="hq-section hq-reveal hq-ships">
          <Heading n="08" kicker="releases" title="Upgrading is one merge." />
          <div className="hq-ship-grid">
            {SHIPS.map(({ icon: Icon, title, text }, i) => (
              <div key={title} className="hq-ship">
                <Icon aria-hidden="true" />
                <h3>{title}</h3>
                <p>{text}</p>
                {i === 2 ? (
                  <a
                    className="hq-text-link"
                    href={ISSUES_URL}
                    target="_blank"
                    rel="noreferrer"
                  >
                    See the open issues <ArrowUpRight aria-hidden="true" />
                  </a>
                ) : null}
              </div>
            ))}
          </div>
        </section>

        <section className="hq-outro hq-reveal">
          <div className="hq-outro-copy">
            <p className="hq-kicker">
              <b>09</b>your turn
            </p>
            <h2>Go build your HQ.</h2>
            <p>
              Install it, set up one repository, and give your agents a home. A
              server and a team can come later.
            </p>
            <div className="hq-actions">
              {starButton}
              <a
                className="hq-button hq-button-ghost"
                href={QUICKSTART_URL}
                target="_blank"
                rel="noreferrer"
              >
                <BookOpen aria-hidden="true" /> Quickstart
              </a>
            </div>
          </div>
          <div
            className="hq-outro-anchor"
            data-stage-anchor="outro"
            aria-hidden="true"
          >
            <Wordmark cell={40} />
          </div>
        </section>
      </main>

      <footer className="hq-footer">
        <span className="hq-footer-mark">
          <Wordmark cell={4} /> HQ is Apache-2.0, made by{" "}
          <a href={OWNER_URL} target="_blank" rel="noreferrer">
            {OWNER_NAME}
          </a>
          .
        </span>
        <a href={REPO_URL} target="_blank" rel="noreferrer">
          github.com/{REPO}
        </a>
      </footer>
    </div>
  );
}
