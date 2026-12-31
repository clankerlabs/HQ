import test from "node:test";
import assert from "node:assert/strict";

import {
  type Notice,
  type Row,
  agentsNeedOf,
  rowsOf,
  statusOf,
  coversOf,
  cardsOf,
  cardStatus,
  failureOf,
  refusalOf,
  chainStart,
  chainNext,
  chainClear,
  sinceOf,
  noticeOf,
  noticeAgreed,
  startPath,
  CHAIN_KEY,
  CHAIN_MS,
} from "../src/connectors/connect.ts";
import { CONNECT } from "../src/copy/index.ts";
import { nth } from "../../../packages/common/src/testing/index.ts";

/** A notice that must be there. */
function must(n: Notice | null): Notice {
  if (n === null) throw new Error("no notice");
  return n;
}
/** An error notice that must be there. */
function failing(search: string): Extract<Notice, { kind: "error" }> {
  const n = must(noticeOf(search));
  if (n.kind !== "error") throw new Error(`not an error: ${search}`);
  return n;
}
/** A row the way the server lists it, with what a test leaves out filled in the way `rowsOf` does. */
const make = (
  over: Partial<Row> & Pick<Row, "name" | "label" | "connected">,
): Row => ({
  service: "A",
  host: null,
  purpose: "agents",
  access: null,
  login: null,
  since: null,
  account: null,
  workspaces: null,
  manageUrl: null,
  hosted: false,
  ...over,
});
// The sentences by the code a service came back with.
const ERRORS_BY_CODE: Readonly<Record<string, string | undefined>> =
  CONNECT.errors;

const ACME = {
  account: { id: "acct_7", label: "Ada at Acme" },
  workspaces: [
    { id: "ws_1", label: "Acme" },
    { id: "ws_2", label: "Acme Labs" },
  ],
  manageUrl: "https://clanker.example/settings/connections",
};

test("the rows: label from the data (the name when it has none), a connected row keeps login, since, account, workspaces and the manage link; junk is dropped", () => {
  const rows = rowsOf({
    servers: [
      {
        name: "clanker",
        label: "Workspace",
        service: "Workspace",
        purpose: "agents",
        connected: true,
        login: "ada",
        since: "2026-11-06T10:00:00Z",
        ...ACME,
        hosted: true,
      },
      {
        name: "other",
        service: "Other",
        purpose: "app",
        connected: false,
        login: "left-over",
        since: 123,
        ...ACME,
        hosted: true,
      },
      { name: "", label: "nameless", service: "x", purpose: "app" },
      { name: "of-nothing", purpose: "app" },
      { name: "for-nothing", service: "x" },
      null,
      "x",
      { label: "no name", service: "x", purpose: "app" },
    ],
  });
  assert.deepEqual(rows, [
    {
      name: "clanker",
      label: "Workspace",
      service: "Workspace",
      host: null,
      purpose: "agents",
      access: null,
      connected: true,
      login: "ada",
      since: "2026-11-06T10:00:00Z",
      ...ACME,
      hosted: true,
    },
    {
      name: "other",
      label: "other",
      service: "Other",
      host: null,
      purpose: "app",
      access: null,
      connected: false,
      login: null,
      since: null,
      account: null,
      workspaces: null,
      manageUrl: null,
      hosted: true,
    },
  ]);
  assert.deepEqual(
    rowsOf(null),
    [],
    "no answer (a server without the feature) is no rows",
  );
  assert.deepEqual(rowsOf({}), []);
  assert.deepEqual(rowsOf({ servers: "x" }), []);
});

test("a row's host is one hostname the server states (where access is requested); anything else is none", () => {
  const host = (h: unknown) =>
    rowsOf({
      servers: [
        {
          name: "a",
          label: "A",
          service: "A",
          purpose: "agents",
          host: h,
          connected: false,
        },
      ],
    })[0]?.host;
  assert.equal(host("agents.example"), "agents.example");
  assert.equal(host(" agents.example "), "agents.example");
  for (const bad of [
    "",
    "a b.example",
    "<b>x</b>",
    "https://agents.example",
    "agents.example/x",
    7,
    null,
    undefined,
    "x".repeat(81),
  ])
    assert.equal(host(bad), null, String(bad));
});

test("a row's summary is read part by part: a bad account, a bad workspace entry or a manage link that is not https is left out", () => {
  const row = nth(
    rowsOf({
      servers: [
        {
          name: "a",
          service: "A",
          purpose: "agents",
          connected: true,
          account: { id: "x" },
          workspaces: [{ id: "w", label: "W" }, { id: "v" }],
          manageUrl: "javascript:alert(1)",
        },
      ],
    }),
    0,
  );
  assert.equal(row.account, null);
  assert.equal(row.workspaces, null);
  assert.equal(row.manageUrl, null);
  for (const manageUrl of [
    "http://clanker.example/x",
    "https://u:p@clanker.example/x",
    "not a url",
    7,
  ]) {
    assert.equal(
      rowsOf({
        servers: [
          {
            name: "a",
            service: "A",
            purpose: "agents",
            connected: true,
            manageUrl,
          },
        ],
      })[0]?.manageUrl,
      null,
      String(manageUrl),
    );
  }
  assert.equal(
    rowsOf({
      servers: [
        {
          name: "a",
          service: "A",
          purpose: "agents",
          connected: true,
          manageUrl: "http://127.0.0.1:9/m",
        },
      ],
    })[0]?.manageUrl,
    "http://127.0.0.1:9/m",
    "a local server",
  );
  assert.deepEqual(
    rowsOf({
      servers: [
        {
          name: "a",
          service: "A",
          purpose: "agents",
          connected: true,
          workspaces: [],
        },
      ],
    })[0]?.workspaces,
    [],
  );
});

test("a row's status in words: Not connected, or Connected as <the service's account> (else the login) with since; what it covers on its own line", () => {
  const now = Date.parse("2026-11-06T12:00:00Z");
  assert.equal(
    statusOf(make({ name: "a", label: "A", connected: false })),
    CONNECT.notConnected,
  );
  const row = make({
    name: "a",
    label: "A",
    connected: true,
    login: "ada",
    since: "2026-10-01T09:30:00Z",
    ...ACME,
  });
  assert.equal(
    statusOf(row, { now, locale: "en-GB" }),
    "Connected as Ada at Acme · since 1 Oct 2026",
  );
  assert.equal(
    statusOf({ ...row, account: null }, { now, locale: "en-GB" }),
    "Connected as ada · since 1 Oct 2026",
  );
  assert.equal(
    statusOf(make({ name: "a", label: "A", connected: true })),
    CONNECT.connected,
    "connected but the server named no one",
  );
  assert.equal(coversOf(row), "Covers: Acme, Acme Labs");
  assert.equal(coversOf({ ...row, workspaces: [] }), CONNECT.noCovers);
  assert.equal(
    coversOf({ ...row, workspaces: null }),
    "",
    "the server did not say",
  );
  assert.equal(coversOf({ ...row, connected: false }), "");
  assert.equal(sinceOf("garbage"), "", "an unreadable date is left out");
  assert.equal(sinceOf(null), "");
  const today = new Date(now).toISOString();
  assert.match(
    sinceOf(today, now, "en-GB"),
    /^\d{2}:\d{2}$/,
    "today: the time",
  );
});

test("what the URL says after the consent page: the hint says your agents pick it up by themselves, an error code is worded, an unknown code is one plain line", () => {
  assert.equal(noticeOf(""), null);
  assert.equal(noticeOf("?x=1"), null);
  const ok = must(noticeOf("?connected=clanker"));
  assert.deepEqual(ok, {
    kind: "connected",
    name: "clanker",
    text: "Done. Your agents can use it in a few seconds.",
  });
  assert.ok(
    !/provision/i.test(ok.text + Object.values(CONNECT.confirmBody).join(" ")),
    "no pod verb to run",
  );
  const denied = failing("?connect_error=denied");
  assert.equal(denied.code, "denied");
  assert.equal(denied.text, CONNECT.errors.denied);
  // No access: the sentence names the service by the display name gateway sent, plain without one, never markup.
  const access = failing(
    "?connect_error=access&service=Acme%20Agents&host=agents.example",
  );
  assert.equal(
    access.text,
    "Your team does not have Acme Agents access yet. Request it from agents.example.",
  );
  // The host is where access is requested: without a usable one the sentence sends the person to whoever runs the team.
  assert.equal(
    failing("?connect_error=access&service=Acme%20Agents").text,
    "Your team does not have Acme Agents access yet. Ask whoever runs your team.",
  );
  assert.equal(
    failing("?connect_error=access&service=Acme%20Agents&host=%3Cb%3Ex").text,
    "Your team does not have Acme Agents access yet. Ask whoever runs your team.",
    "markup is no host",
  );
  assert.equal(
    failing("?connect_error=access&service=Acme%20Agents&host=a%20b.example")
      .text,
    "Your team does not have Acme Agents access yet. Ask whoever runs your team.",
    "a host is one word",
  );
  assert.equal(failing("?connect_error=access").text, CONNECT.errors.access);
  assert.equal(
    failing("?connect_error=access&service=%3Cb%3Ex").text,
    CONNECT.errors.access,
    "markup is no name",
  );
  assert.equal(
    failing(`?connect_error=access&service=${"x".repeat(81)}`).text,
    CONNECT.errors.access,
  );
  for (const text of [access.text, CONNECT.errors.access])
    assert.ok(
      !/try again|subscription|credit/i.test(text),
      "a refusal of access is not a fault to retry",
    );
  for (const code of ["discovery", "unsupported"])
    assert.equal(
      failing(`?connect_error=${code}`).text,
      ERRORS_BY_CODE[code],
      `${code} is worded`,
    );
  const odd = failing("?connect_error=issuer_5xx");
  assert.equal(
    odd.text,
    "The connection did not complete. Try again.",
    "an unknown code is one friendly line, never the code",
  );
  for (const text of [
    ok.text,
    denied.text,
    odd.text,
    ...Object.values(CONNECT.errors),
    ...Object.values(CONNECT.confirmBody),
    CONNECT.manage,
    CONNECT.noCovers,
    ...Object.values(CONNECT.allow),
  ]) {
    assert.ok(!/github|oauth|better.?auth/i.test(text), `plain words: ${text}`);
  }
});

test("the link that starts a connection is a path on this origin, the name encoded", () => {
  assert.equal(startPath("clanker"), "/connect/clanker/start");
  assert.equal(startPath("a b/c"), "/connect/a%20b%2Fc/start");
});

// ---- one card per service ----------------------------------------------------------

const POD_KEY = {
  servers: [
    {
      name: "service",
      label: "service",
      service: "Workspace",
      purpose: "agents",
      connected: true,
      login: "ada",
      since: "2026-10-01T09:30:00Z",
      ...ACME,
    },
    {
      name: "service-app",
      label: "Workspace",
      service: "Workspace",
      purpose: "app",
      connected: false,
    },
    {
      name: "plain",
      label: "Plain",
      service: "Plain",
      purpose: "agents",
      connected: false,
    },
  ],
};

test("the rows of one service are ONE card: agents first, then the app; one status line for the pair", () => {
  const cards = cardsOf(
    rowsOf({
      servers: [
        nth(POD_KEY.servers, 1),
        nth(POD_KEY.servers, 0),
        nth(POD_KEY.servers, 2),
      ],
    }),
  );
  assert.deepEqual(
    cards.map((c) => [c.title, c.rows.map((r) => r.name)]),
    [
      ["Workspace", ["service", "service-app"]],
      ["Plain", ["plain"]],
    ],
  );
  const svc = nth(cards, 0);
  const plain = nth(cards, 1);
  assert.equal(svc.some, true);
  assert.equal(svc.connected, false);
  assert.deepEqual(
    svc.missing.map((r) => r.name),
    ["service-app"],
  );
  assert.equal(
    svc.lead?.name,
    "service",
    "the account is read from the agents row",
  );
  assert.equal(
    cardStatus(svc),
    "Still to allow: using its automations here.",
    "what is missing is said",
  );
  assert.equal(cardStatus(plain), CONNECT.notConnected);
  assert.equal(plain.some, false);
  const both = nth(
    cardsOf(
      rowsOf({
        servers: [
          nth(POD_KEY.servers, 0),
          { ...nth(POD_KEY.servers, 1), connected: true },
        ],
      }),
    ),
    0,
  );
  assert.equal(both.connected, true);
  assert.equal(both.missing.length, 0);
  assert.equal(
    cardStatus(both, {
      now: Date.parse("2026-11-06T12:00:00Z"),
      locale: "en-GB",
    }),
    "Connected as Ada at Acme · since 1 Oct 2026",
  );
});

test("the Agents screen's line: one per service whose agents' approval is not given; none once it is, none for a team with no service, none for an app-only service", () => {
  const rows = rowsOf({
    servers: [
      {
        name: "service",
        label: "service",
        service: "Workspace",
        purpose: "agents",
        connected: false,
      },
      {
        name: "service-app",
        label: "Workspace",
        service: "Workspace",
        purpose: "app",
        connected: true,
      },
      {
        name: "tools",
        label: "Tools",
        service: "Tools",
        purpose: "agents",
        connected: true,
      },
      {
        name: "only-app",
        label: "Mine",
        service: "Mine",
        purpose: "app",
        connected: false,
      },
    ],
  });
  assert.deepEqual(
    agentsNeedOf(rows).map((n) => [n.title, n.named]),
    [["Workspace", true]],
  );
  assert.deepEqual(
    agentsNeedOf(
      rowsOf({
        servers: [
          {
            name: "a",
            label: "a",
            service: "a",
            purpose: "agents",
            connected: false,
          },
        ],
      }),
    ).map((n) => [n.title, n.named]),
    [[CONNECT.unnamed, false]],
  );
  assert.deepEqual(agentsNeedOf([]), []);
  assert.equal(
    CONNECT.agentsNeed("Workspace"),
    "Your agents cannot use Workspace yet. Allow it in You, under Connectors.",
  );
  assert.equal(
    CONNECT.agentsNeed(null),
    "Your agents cannot use it yet. Allow it in You, under Connectors.",
  );
});

// ---- the chain: one Connect, every approval ----------------------------------------

function memory() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    has: (k: string) => m.has(k),
  };
}

test("the chain: back from the first approval, the second is next; back from the last, it is done and forgotten", () => {
  const st = memory();
  const t0 = 1_000_000;
  chainStart(st, ["service", "service-app"], t0);
  assert.equal(chainNext(st, "service", t0 + 5000), "service-app");
  assert.ok(st.has(CHAIN_KEY), "kept until the last one is back");
  assert.equal(chainNext(st, "service-app", t0 + 9000), null);
  assert.ok(!st.has(CHAIN_KEY), "forgotten");
  assert.equal(
    chainNext(st, "service", t0 + 9500),
    null,
    "nothing is chained any more",
  );
});

test("the chain is ten minutes: later it is over, and a name it does not hold, or junk, ends it", () => {
  const st = memory();
  chainStart(st, ["a", "b"], 0);
  assert.equal(chainNext(st, "a", CHAIN_MS + 1), null, "over");
  assert.ok(!st.has(CHAIN_KEY));
  chainStart(st, ["a", "b"], 0);
  assert.equal(chainNext(st, "x", 1), null, "not in the chain");
  assert.ok(!st.has(CHAIN_KEY));
  st.setItem(CHAIN_KEY, "{nope");
  assert.equal(chainNext(st, "a", 1), null, "unreadable");
  st.setItem(CHAIN_KEY, JSON.stringify({ names: [1, 2], at: 0 }));
  assert.equal(chainNext(st, "a", 1), null, "not names");
  chainStart(st, ["a", "b"], 0);
  chainClear(st);
  assert.ok(!st.has(CHAIN_KEY), "an error on the way clears it");
  // No storage at all (private mode): nothing throws, nothing chains.
  const none = {
    getItem: () => {
      throw new Error("no");
    },
    setItem: () => {
      throw new Error("no");
    },
    removeItem: () => {
      throw new Error("no");
    },
  };
  chainStart(none, ["a", "b"]);
  assert.equal(chainNext(none, "a"), null);
  chainClear(none);
});

test("a service that said this team has no access (the gateway marks the row for a day) is a refused card: no Connect to walk to, the sentence names the service", () => {
  const rows = rowsOf({
    servers: [
      {
        name: "clanker",
        label: "clanker",
        service: "Acme Agents",
        host: "agents.example",
        purpose: "agents",
        connected: false,
        access: "refused",
      },
      {
        name: "acme-tools",
        label: "Acme Agents",
        service: "Acme Agents",
        host: "agents.example",
        purpose: "app",
        connected: false,
      },
      {
        name: "other",
        label: "Other",
        service: "Other",
        purpose: "agents",
        connected: false,
      },
      {
        name: "stale",
        label: "Stale",
        service: "Stale",
        purpose: "agents",
        connected: true,
        access: "refused",
      },
    ],
  });
  assert.deepEqual(
    rows.map((r) => r.access),
    ["refused", null, null, null],
    "a connected row is never refused",
  );
  const cards = cardsOf(rows);
  const svc = nth(cards, 0);
  const other = nth(cards, 1);
  const stale = nth(cards, 2);
  assert.equal(svc.refused, true, "either row says so for the card");
  assert.equal(other.refused, false);
  assert.equal(stale.refused, false);
  assert.equal(
    svc.host,
    "agents.example",
    "the card knows where access is requested",
  );
  assert.equal(other.host, null);
  assert.equal(
    CONNECT.accessRefused(svc.title, svc.host),
    "Your team does not have Acme Agents access yet. Request it from agents.example.",
  );
  assert.equal(
    CONNECT.accessRefused(other.title, other.host),
    "Your team does not have Other access yet. Ask whoever runs your team.",
    "no host: ask whoever runs the team",
  );
});

test("a failed disconnect says a worded reason or a plain line, never the server's own text (it may name the service by its id)", () => {
  assert.equal(
    failureOf({
      code: "unknown_server",
      message: "this server lists no service named acme-tools",
    }),
    CONNECT.errors.unknown_server,
  );
  assert.equal(
    failureOf({ code: "weird", message: "no service named acme-tools" }),
    CONNECT.failed,
  );
  assert.equal(failureOf(new Error("boom clanker")), CONNECT.failed);
  assert.equal(failureOf(null), CONNECT.failed);
});

test("the card is named by the service's display name only: the id of a server (`name`) is in no word the app builds", () => {
  const card = nth(
    cardsOf(
      rowsOf({
        servers: [
          {
            name: "clanker",
            label: "clanker",
            service: "Acme Agents",
            purpose: "agents",
            connected: true,
            login: "ada",
          },
          {
            name: "acme-tools",
            label: "Acme Agents",
            service: "Acme Agents",
            purpose: "app",
            connected: true,
          },
        ],
      }),
    ),
    0,
  );
  const said = [
    card.title,
    cardStatus(card),
    ...card.rows.map((r) => CONNECT.allow[r.purpose]),
    CONNECT.confirmTitle(card.title, "app"),
    CONNECT.disconnected(card.title, "agents"),
    ...Object.values(CONNECT.note),
  ];
  for (const text of said)
    assert.ok(
      !/acme-tools|\bclanker\b(?!\.)/.test(text),
      `no server id in: ${text}`,
    );
});

test("every card has a title that is a display name, never a server id; the notes say what each connection is for", () => {
  const data = {
    servers: [
      // this repository's own: the pod entry carries no label of its own, the service's name comes with it from the gateway
      {
        name: "clanker",
        label: "clanker",
        service: "Acme Agents",
        host: "agents.example",
        purpose: "agents",
        connected: false,
      },
      {
        name: "acme-tools",
        label: "Acme Agents",
        service: "Acme Agents",
        host: "agents.example",
        purpose: "app",
        connected: false,
      },
      {
        name: "my-tools",
        label: "Tools",
        service: "Tools",
        purpose: "agents",
        connected: false,
      },
      // no name but its id: the gateway sends that as the service
      {
        name: "bare",
        label: "bare",
        service: "bare",
        purpose: "agents",
        connected: false,
      },
    ],
  };
  const cards = cardsOf(rowsOf(data));
  assert.deepEqual(
    cards.map((c) => c.title),
    ["Acme Agents", "Tools", CONNECT.unnamed],
  );
  assert.ok(
    cards.every((c) => c.title !== "Service"),
    "the word Service is never a title",
  );
  for (const card of cards) {
    assert.ok(card.title && card.title.trim(), "a title");
    assert.ok(
      !card.rows.some((r) => r.name === card.title),
      `"${card.title}" is a server id`,
    );
  }
  assert.equal(CONNECT.title, "Connectors");
  assert.deepEqual(Object.keys(CONNECT.note), ["agents", "app"]);
  // The refusal is worded by the title, or plainly when the card has none.
  assert.equal(
    refusalOf(nth(cards, 0)),
    "Your team does not have Acme Agents access yet. Request it from agents.example.",
  );
  assert.equal(
    refusalOf(nth(cards, 1)),
    "Your team does not have Tools access yet. Ask whoever runs your team.",
  );
  assert.equal(refusalOf(nth(cards, 2)), CONNECT.errors.access);
});

// ---- the return notice agrees with what the server then says -----------------

test('back from the consent page, "connected" is said only when a read of the connections says so', () => {
  const back = must(noticeOf("connected=clanker"));
  const rows = (connected: boolean) =>
    rowsOf({
      servers: [
        {
          name: "clanker",
          label: "Workspace",
          service: "Workspace",
          purpose: "agents",
          connected,
        },
      ],
    });
  // Nothing read yet: nothing is said (the page waits for the read, it does not assume).
  assert.equal(noticeAgreed(back, null), "pending");
  // The read agrees: the notice stands.
  assert.deepEqual(noticeAgreed(back, rows(true)), back);
  // A service only this app uses has no agents to wait for: its own line.
  const ours = rowsOf({
    servers: [
      {
        name: "clanker",
        label: "Workspace",
        service: "Workspace",
        purpose: "app",
        connected: true,
      },
    ],
  });
  assert.deepEqual(noticeAgreed(back, ours), {
    ...back,
    text: CONNECT.appConnected,
  });
  // The read does not (the approval did not take, or a stale URL): not "connected", and not a silence either.
  assert.deepEqual(noticeAgreed(back, rows(false)), {
    kind: "error",
    code: "failed",
    text: CONNECT.errors.failed,
  });
  // The URL names something the server does not list: nothing to say.
  assert.equal(
    noticeAgreed(must(noticeOf("connected=other")), rows(true)),
    null,
  );
});

test("an error return is said as it is, and no notice at all is no notice", () => {
  const refused = must(noticeOf("connect_error=denied"));
  assert.deepEqual(
    noticeAgreed(refused, null),
    refused,
    "an error needs no read to be true",
  );
  assert.deepEqual(noticeAgreed(refused, []), refused);
  assert.equal(noticeAgreed(null, []), null);
});
