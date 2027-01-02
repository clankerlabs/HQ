// src/connectors/address-ask.tsx -- a site outside the list my agent's computer keeps: the card under an answer of MY agent that
// needs one, and the ones I allowed, with Stop now. An allowed site is for all my agents and ends by itself after an hour.

import { Button } from "@clankerlabs/common/ui";
import type { Addresses, Message } from "@/api/answers.ts";
import { useApp } from "@/app/app-context.tsx";
import { Problem } from "@/app/confirmed.tsx";
import { useNow } from "@/app/hooks.ts";
import { useRead } from "@/app/use-read.ts";
import { useSubmit } from "@/app/use-submit.ts";
import * as store from "@/chat/chat-store.ts";
import { clock } from "@/chat/chat-view.ts";
import type { AskedAddress } from "@/connectors/address.ts";
import { ADDRESS, CONNECTORS } from "@/copy/index.ts";
import { opened, useChat } from "../chat/chat-provider.tsx";

const allowedNow = (read: Addresses | null, now: number) =>
  (read?.addresses ?? []).filter((a) => a.until > now);

/** `m` is a finished answer of my agent's, in its own channel; `agent` is its name. */
export function AddressAsk({
  m,
  agent,
  asked: { host, why },
}: {
  m: Message;
  agent: string;
  asked: AskedAddress;
}) {
  const { api } = useApp();
  const { actions, state } = useChat();
  const now = useNow(20000);
  const deciding = useSubmit();
  const root = m.re ?? m.id;
  // Said in the thread already, by me: the agent has its answer.
  const answered = store
    .thread(state, root)
    .some((r) => store.isMine(state, r) && r.createdAt > m.createdAt);
  const read = useRead(() => api.addresses(), [api, m.id], [answered]);
  const open = allowedNow(read.data, now).find((a) => a.host === host);
  if (!read.data || (answered && !open)) return null;
  const tell = (text: string) =>
    opened(actions).send({ channel: m.channel, re: root, text });
  const allow = () =>
    deciding.run(async () => {
      await api.allowAddress(host);
      await tell(ADDRESS.goOnMessage(host));
    });
  const deny = () => deciding.run(() => tell(ADDRESS.goWithoutMessage(host)));
  const off = deciding.busy || deciding.state === "done";
  return (
    <div
      className="flex flex-col items-start gap-3 rounded-(--radius-panel) border border-border border-l-[3px] border-l-primary bg-card p-3"
      data-testid="address-ask"
      data-answered={answered}
    >
      <span className="flex w-full min-w-0 flex-col gap-1">
        <span className="text-sm font-medium break-words">
          {open
            ? ADDRESS.until(host, clock(open.until))
            : ADDRESS.needs(agent, host)}
        </span>
        {why && !open ? (
          <span className="text-sm break-words text-body">{why}</span>
        ) : null}
        {open ? null : (
          <span className="text-[13px] text-muted-foreground">
            {read.data.may ? ADDRESS.means : ADDRESS.managers(host)}
          </span>
        )}
      </span>
      {answered ? null : open ? (
        <Button
          disabled={off}
          onClick={() => deciding.run(() => tell(ADDRESS.goOnMessage(host)))}
          data-testid="address-ask-go-on"
        >
          {CONNECTORS.tellGoOn(agent)}
        </Button>
      ) : (
        <span className="flex flex-wrap gap-2 max-sm:grid max-sm:w-full max-sm:grid-cols-2">
          {read.data.may ? (
            <Button
              disabled={off}
              onClick={allow}
              data-testid="address-ask-allow"
            >
              {ADDRESS.allow}
            </Button>
          ) : null}
          <Button
            variant="outline"
            disabled={off}
            onClick={deny}
            data-testid="address-ask-deny"
          >
            {read.data.may ? ADDRESS.deny : ADDRESS.without}
          </Button>
        </span>
      )}
      <Problem text={deciding.error} testID="address-ask-problem" />
    </div>
  );
}

/** The sites I allowed and that are still open; nothing when there are none. */
export function AllowedSites() {
  const { api } = useApp();
  const now = useNow(20000);
  const stopping = useSubmit();
  const read = useRead(() => api.addresses(), [api], [stopping.state]);
  const open = allowedNow(read.data, now);
  if (!open.length) return null;
  return (
    <section className="flex flex-col gap-3" data-testid="allowed-sites">
      <h3 className="eyebrow">{ADDRESS.title}</h3>
      {open.map(({ host, until }) => (
        <div key={host} className="flex items-center gap-3 text-sm">
          <span className="min-w-0 flex-1 break-words">
            {ADDRESS.until(host, clock(until))}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={stopping.busy}
            onClick={() => stopping.run(() => api.stopAddress(host))}
            data-testid={`stop-site-${host}`}
          >
            {ADDRESS.stop}
          </Button>
        </div>
      ))}
      <Problem text={stopping.error} testID="allowed-sites-problem" />
    </section>
  );
}
