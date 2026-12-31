// src/connectors/connections.tsx -- Connectors, in Settings: the team's own first, as one list (connectors-view.tsx) with what the
// person's agents may use of them (agents-may.tsx), then ONE CARD for each other service the team uses. The person is
// linked to the team's own by the app itself, so nothing here asks them to turn anything on. The section is there only
// where there is something to connect: a team with none sees no card and no section. The Agents screen carries only
// `ConnectionsNotice`: one line while the agents' approval at another service is not given, with a button to this section.

import { useEffect, useRef, useState } from "react";
import { Check, ExternalLink } from "lucide-react";
import { useSearch } from "wouter";

import { Badge } from "@clankerlabs/common/ui";
import { Button } from "@clankerlabs/common/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@clankerlabs/common/ui";
import { cn } from "@clankerlabs/common/ui";
import { CHAT, CONNECT } from "@/copy/index.ts";
import { youPath } from "@/app/places.ts";
import { ApiError } from "@/api/api.ts";
import {
  type AgentsNeed,
  type Card,
  type Notice as Returned,
  type Row,
  agentsNeedOf,
  cardStatus,
  cardsOf,
  chainClear,
  chainNext,
  chainStart,
  coversOf,
  failureOf,
  noticeAgreed,
  noticeOf,
  refusalOf,
  rowsOf,
  startPath,
} from "@/connectors/connect.ts";
import {
  connectionCard,
  readEvent,
} from "@/connectors/connection-card-lifecycle.ts";
import { AgentsMay } from "./agents-may.tsx";
import { useApp } from "../app/app-context.tsx";
import { Connectors, Unshown } from "./connectors-view.tsx";
import { useLifecycleMap } from "../app/use-lifecycle.ts";
import { useRead } from "../app/use-read.ts";
import { Section } from "../app/screen.tsx";

type CardState = (typeof connectionCard)["initial"];
/** One line this screen says about what it did. */
interface Notice {
  kind: "disconnected" | "error";
  text: string;
}
/** A row the person asked to turn off, awaiting their yes. */
interface Confirm {
  card: Card;
  row: Row;
}

// Session storage, or nothing (a browser that refuses it just loses the chain: the card says what is left).
const chainStorage = () => {
  try {
    return globalThis.sessionStorage || null;
  } catch {
    return null;
  }
};

// Connections: ONE CARD PER SERVICE (gateway's GET /connect rows, grouped by
// `service`). A service may be allowed for two things -- your agents using it, and
// using its apps and workflows here -- each its own approval at the service.
// Connect walks both in a row (src/connectors/connect.ts `chain*`: the names still to go are
// kept in session storage for ten minutes); stopping after the first leaves that
// one connected and the card says what is missing, with Finish connecting. Connect
// is a plain link to the first approval: the worker sends the browser to the
// service's consent page and it comes back to Settings with `?connected=<name>` or
// `?connect_error=<code>` (src/connectors/connect.ts words both). Under Manage, each is
// turned off on its own (asked first, one DELETE, the rows read again) and a link
// to change what the connection covers opens at the service in a new tab. While the app's own
// is connected, the card holds its apps (connectors-view.tsx). Nothing listed: nothing shown.
interface ServiceCardProps {
  card: Card;
  state: CardState;
  /** Is a connection starting? false when one is on its way already. */
  onConnect: () => boolean;
  onDisconnect: (card: Card, row: Row) => void;
  onCheckAgain: () => void;
}

/** The link that starts every approval still missing, one after the other. */
function StartLink({
  missing,
  label,
  busy,
  onConnect,
  variant,
}: {
  missing: readonly Row[];
  label: string;
  busy: boolean;
  onConnect: () => boolean;
  variant?: "outline";
}) {
  const next = missing[0];
  if (!next) return null;
  return (
    <Button
      asChild
      size={variant ? "sm" : "default"}
      variant={variant ?? "default"}
      className={cn("self-start", busy && "pointer-events-none opacity-60")}
    >
      <a
        href={startPath(next.name)}
        data-testid={`connect-${next.name}`}
        aria-disabled={busy ? "true" : undefined}
        onClick={(e) => {
          // On its way already: a second press is not a second flow.
          if (!onConnect()) {
            e.preventDefault();
            return;
          }
          const st = chainStorage();
          if (st)
            chainStart(
              st,
              missing.map((r) => r.name),
            );
        }}
      >
        {busy ? CONNECT.opening : label}
      </a>
    </Button>
  );
}

/** A card that could not be read: the person is told, and may try again. */
function Unchecked({
  head,
  onCheckAgain,
}: {
  head: string;
  onCheckAgain: () => void;
}) {
  return (
    <div
      className="flex flex-wrap items-center gap-2"
      data-testid={`connect-unread-${head}`}
    >
      <span className="text-sm text-muted-foreground">
        {CONNECT.readFailed}
      </span>
      <Button
        variant="outline"
        size="sm"
        onClick={onCheckAgain}
        data-testid={`connect-check-${head}`}
      >
        {CONNECT.checkAgain}
      </Button>
    </div>
  );
}

function ServiceCard({
  card,
  state,
  onConnect,
  onDisconnect,
  onCheckAgain,
}: ServiceCardProps) {
  const [managing, setManaging] = useState(false);
  const connecting = state === "connecting";
  const disconnecting = state === "disconnecting";
  const lead = card.lead;
  const own = card.refused
    ? undefined
    : card.rows.find((r) => r.purpose === "app" && r.connected);
  const covers = coversOf(lead);
  // The first row names the card's buttons and lines for the tests (a card always has one).
  const head = card.rows[0]?.name ?? "";
  return (
    <div
      className="flex flex-col gap-3 border-t border-border pt-4 first:border-t-0 first:pt-0"
      data-testid={`connect-card-${card.key}`}
    >
      <div className="flex items-center gap-2">
        <span
          className="min-w-0 flex-1 truncate text-sm font-medium"
          data-testid={`connect-label-${head}`}
        >
          {card.title}
        </span>
        <Badge
          variant={
            card.connected && !card.refused
              ? "success"
              : card.some
                ? "warning"
                : "secondary"
          }
          data-testid={
            card.some && !card.refused ? undefined : `connect-status-${head}`
          }
        >
          {card.connected && !card.refused
            ? CONNECT.connected
            : card.some
              ? CONNECT.half
              : CONNECT.notConnected}
        </Badge>
      </div>
      {state === "error" ? (
        <Unchecked head={head} onCheckAgain={onCheckAgain} />
      ) : null}
      {card.refused ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid={`connect-refused-${head}`}
        >
          {refusalOf(card)}
        </p>
      ) : card.some ? (
        <span
          className="font-meta text-[11px] break-words text-muted-foreground"
          data-testid={`connect-status-${head}`}
        >
          {cardStatus(card)}
        </span>
      ) : null}
      {card.refused ? null : (
        <ul className="flex flex-col gap-1.5">
          {card.rows.map((row) => (
            <li
              key={row.name}
              className="flex items-start gap-2 text-sm"
              data-testid={`connect-line-${row.name}`}
              data-on={row.connected ? "yes" : "no"}
            >
              {row.connected ? (
                <Check className="mt-0.5 size-4 shrink-0 text-success" />
              ) : (
                <span className="mt-1 size-3.5 shrink-0 rounded-(--radius-pill) border border-input" />
              )}
              <span
                className={
                  row.connected ? "text-foreground" : "text-muted-foreground"
                }
              >
                {CONNECT.allow[row.purpose]}
              </span>
            </li>
          ))}
        </ul>
      )}
      {covers && lead ? (
        <span
          className="text-xs break-words text-subtle-foreground"
          data-testid={`connect-workspaces-${lead.name}`}
        >
          {covers}
        </span>
      ) : null}
      {own ? <Connectors name={own.name} /> : null}
      <div className="flex flex-wrap items-center gap-2">
        {card.refused ? null : (
          <StartLink
            missing={card.missing}
            label={card.some ? CONNECT.finish : CONNECT.connect}
            busy={connecting}
            onConnect={onConnect}
          />
        )}
        {card.some ? (
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={managing}
            onClick={() => setManaging((m) => !m)}
            data-testid={`connect-manage-toggle-${head}`}
          >
            {CONNECT.manage}
          </Button>
        ) : null}
      </div>
      {managing ? (
        <div
          className="flex flex-col gap-3 rounded-(--radius-control) border border-border p-3"
          data-testid={`connect-managing-${head}`}
        >
          {card.rows
            .filter((r) => r.connected)
            .map((row) => (
              <div key={row.name} className="flex flex-col gap-1.5">
                <div className="flex items-center gap-3">
                  <span className="min-w-0 flex-1 text-sm">
                    {CONNECT.allow[row.purpose]}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={disconnecting || connecting}
                    onClick={() => onDisconnect(card, row)}
                    data-testid={`disconnect-${row.name}`}
                  >
                    {disconnecting ? CONNECT.disconnecting : CONNECT.disconnect}
                  </Button>
                </div>
                <span
                  className="text-xs break-words text-subtle-foreground"
                  data-testid={`connect-note-${row.name}`}
                >
                  {CONNECT.note[row.purpose]}
                </span>
              </div>
            ))}
          {lead && lead.manageUrl ? (
            <a
              href={lead.manageUrl}
              target="_blank"
              rel="noreferrer"
              className="link-action inline-flex items-center gap-1 self-start"
              data-testid={`connect-manage-${lead.name}`}
            >
              {CONNECT.manageCovers}
              <ExternalLink className="size-3" />
            </a>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function Connections() {
  const { api } = useApp();
  const search = useSearch();
  const [rows, setRows] = useState<Row[] | null>(null); // null until read
  const [returned, setReturned] = useState<Returned | null>(null); // what the consent page's return said, until a read agrees
  const [notice, setNotice] = useState<Notice | null>(null); // what this screen did
  const [confirm, setConfirm] = useState<Confirm | null>(null); // being disconnected
  const [unread, setUnread] = useState(false); // the last read failed
  const [tick, setTick] = useState(0);
  // One lifecycle per service's card: what the server says and what the person does.
  const [stateOf, send] = useLifecycleMap(connectionCard);
  // A delete in flight: what is read meanwhile is not the answer to it.
  const deleting = useRef(false);
  const afterDisconnect = useRef<{ name: string; text: string } | null>(null); // said once a read confirms it
  const cardsNow = useRef<Card[]>([]);

  // What the URL says after the consent page, read once and taken off the URL
  // so a reload does not say it twice. Back from one approval of a chain, the
  // next is started at once (and nothing is said yet). "Connected" is said only
  // once a read of the connections agrees (see `shown` below).
  useEffect(() => {
    const n = noticeOf(search);
    if (!n) return;
    const st = chainStorage();
    if (n.kind === "connected") {
      const next = st ? chainNext(st, n.name) : null;
      if (next) {
        globalThis.location.replace(startPath(next));
        return;
      }
    } else if (st) {
      chainClear(st);
    }
    setReturned(n);
    globalThis.history.replaceState(
      globalThis.history.state,
      "",
      globalThis.location.pathname,
    );
  }, [search]);

  // Every read is the truth for every card: it moves each card's lifecycle.
  useEffect(() => {
    if (!api) return undefined;
    let cancelled = false;
    api
      .link()
      .then((d) => {
        if (cancelled || deleting.current) return;
        const next = rowsOf(d);
        const cards = cardsOf(next);
        cardsNow.current = cards;
        for (const card of cards) send(card.key, readEvent(card));
        // A disconnection is said once a read confirms it, and as a failure when it does not.
        const done = afterDisconnect.current;
        if (done) {
          afterDisconnect.current = null;
          const row = next.find((r) => r.name === done.name);
          setNotice(
            row && !row.connected
              ? { kind: "disconnected", text: done.text }
              : { kind: "error", text: CONNECT.failed },
          );
        }
        setRows(next);
        setUnread(false);
      })
      .catch((e: unknown) => {
        if (cancelled || deleting.current) return;
        // What was known stays, with the card saying it could not be checked.
        for (const card of cardsNow.current) send(card.key, "read_failed");
        if (afterDisconnect.current) {
          afterDisconnect.current = null;
          setNotice({ kind: "error", text: CONNECT.readFailed });
        }
        setUnread(!(e instanceof ApiError && e.code === "not_configured"));
      });
    return () => {
      cancelled = true;
    };
  }, [api, tick, send]);

  // A page the browser brings back as it was left ("connecting", the link spent) is a card ready again.
  useEffect(() => {
    const shown = () => {
      for (const card of cardsNow.current) send(card.key, "page_shown");
    };
    globalThis.addEventListener("pageshow", shown);
    return () => globalThis.removeEventListener("pageshow", shown);
  }, [send]);

  const disconnect = async ({ card, row }: Confirm) => {
    setConfirm(null);
    if (!send(card.key, "disconnect_press").ok) return;
    deleting.current = true;
    try {
      await api.disconnect(row.name);
      deleting.current = false;
      afterDisconnect.current = {
        name: row.name,
        text: CONNECT.disconnected(card.title, row.purpose),
      };
      send(card.key, "disconnect_done");
      setTick((n) => n + 1);
    } catch (e) {
      deleting.current = false;
      send(card.key, "disconnect_failed");
      setNotice({ kind: "error", text: failureOf(e) });
    }
  };

  // The return notice, once a read agrees with it; what this screen did is said as it happened.
  const back = noticeAgreed(returned, rows);
  const shown = notice || (back && back !== "pending" ? back : null);

  const again = () => setTick((n) => n + 1);
  if (!rows && unread)
    return (
      <Section title={CONNECT.title} testID="integrations">
        <Unshown again={again} />
      </Section>
    );
  // Nothing listed -- the team has none -- is no section at all.
  if (!rows?.length) return null;
  const cards = cardsOf(rows);
  const own = cards.find((c) => c.hosted);
  const ownApp = own?.rows.find((r) => r.purpose === "app" && r.connected);
  const agents = own?.rows.find((r) => r.purpose === "agents" && r.connected);
  return (
    <Section title={CONNECT.title} testID="integrations">
      {shown ? (
        <p
          className={cn(
            "border-l-2 py-1 pl-3 font-mono text-xs",
            shown.kind === "error"
              ? "border-destructive text-destructive"
              : "border-success text-success",
          )}
          role={shown.kind === "error" ? "alert" : "status"}
          data-testid={
            shown.kind === "error" ? "connect-error" : "connect-hint"
          }
        >
          {shown.text}
        </p>
      ) : null}
      {ownApp ? (
        <Connectors name={ownApp.name} hosted />
      ) : own ? (
        <Unshown again={again} />
      ) : null}
      {agents ? <AgentsMay row={agents.name} /> : null}
      {cards
        .filter((c) => !c.hosted)
        .map((card) => (
          <ServiceCard
            key={card.key}
            card={card}
            state={stateOf(card.key)}
            onConnect={() => send(card.key, "connect_press").ok}
            onDisconnect={(c, row) => setConfirm({ card: c, row })}
            onCheckAgain={again}
          />
        ))}
      <Dialog
        open={!!confirm}
        onOpenChange={(o) => (o ? null : setConfirm(null))}
      >
        <DialogContent closeLabel={CHAT.close}>
          <DialogHeader>
            <DialogTitle>
              {confirm
                ? CONNECT.confirmTitle(confirm.card.title, confirm.row.purpose)
                : ""}
            </DialogTitle>
            <DialogDescription>
              {confirm ? CONNECT.confirmBody[confirm.row.purpose] : ""}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setConfirm(null)}
              data-testid="disconnect-cancel"
            >
              {CONNECT.cancel}
            </Button>
            <Button
              variant="destructive"
              onClick={() => confirm && disconnect(confirm)}
              data-testid="disconnect-confirm"
            >
              {CONNECT.disconnect}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Section>
  );
}

/**
 * The Agents screen's line: your agents cannot use a service yet, and where to
 * allow it (Settings, under Connectors). One per service whose agents' approval is
 * not given; nothing once it is, and nothing when the team has none
 * or the read fails (the card in Settings says what is wrong).
 */
export function ConnectionsNotice() {
  const { api, navigate } = useApp();
  const need: AgentsNeed[] =
    useRead(async () => agentsNeedOf(rowsOf(await api.connections())), [api])
      .data ?? [];
  if (!need.length) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="connections-notice">
      {need.map((n) => (
        <div
          key={n.key}
          className="flex flex-col gap-3 rounded-(--radius-control) border border-border p-3 sm:flex-row sm:items-center"
          data-testid="connections-need"
        >
          <span className="min-w-0 flex-1 text-sm break-words">
            {CONNECT.agentsNeed(n.named ? n.title : null)}
          </span>
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            onClick={() => navigate(youPath("connectors"))}
            data-testid="connections-open"
          >
            {CONNECT.openSettings}
          </Button>
        </div>
      ))}
    </div>
  );
}
