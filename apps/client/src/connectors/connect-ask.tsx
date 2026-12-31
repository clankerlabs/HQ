// src/connectors/connect-ask.tsx -- under an answer of MY agent that gives an address to connect an account at: what it needs,
// and the button for it. The account is connected at its own page (src/connectors/account-page.tsx), which leads back here; the
// agent is then told to go on, in the same thread, as a message of mine.

import { Button } from "@clankerlabs/common/ui";
import type { Message } from "@/api/answers.ts";
import * as store from "@/chat/chat-store.ts";
import { askedAt, keptOf } from "@/connectors/connecting.ts";
import { ownAppOf } from "@/connectors/connect.ts";
import { CONNECTORS } from "@/copy/index.ts";
import { boardPath } from "@/team/workspace.ts";
import { useApp } from "@/app/app-context.tsx";
import {
  accountPath,
  remember,
  tabStorage,
  useGoesOn,
} from "@/connectors/connecting-store.ts";
import { useRead } from "@/app/use-read.ts";
import { useSubmit } from "@/app/use-submit.ts";
import { opened, useChat } from "../chat/chat-provider.tsx";

/** `m` is a finished answer of my agent's; `agent` is its name. */
export function ConnectAsk({
  m,
  agent,
  text,
}: {
  m: Message;
  agent: string;
  text: string;
}) {
  const asked = askedAt(text);
  return asked ? (
    <Card key={asked.connection} m={m} agent={agent} {...asked} />
  ) : null;
}

function Card({
  m,
  agent,
  integration: named,
  connection,
}: {
  m: Message;
  agent: string;
  integration: string | null;
  connection: string;
}) {
  const { api, navigate } = useApp();
  const { actions, state, board } = useChat();
  const read = useRead(async () => {
    // An address of the connectors' own names no integration: it is the one this HQ runs.
    const integration = named ?? ownAppOf(await api.connections());
    return integration
      ? {
          integration,
          ...(await api.accountConnection(integration, connection)),
        }
      : null;
  }, [api, named, connection]);
  const telling = useSubmit();
  const at = read.data;
  // Said in the thread already, by me: the agent has its answer.
  const answered = store
    .thread(state, m.re ?? m.id)
    .some((r) => store.isMine(state, r) && r.createdAt > m.createdAt);
  const tell = (words: string) =>
    telling.run(() =>
      opened(actions).send({
        channel: m.channel,
        re: m.re ?? m.id,
        text: words,
      }),
    );
  const connected = at?.status === "completed";
  useGoesOn(
    connection,
    connected && !answered && keptOf(tabStorage(), connection).go === "agent",
    () => at && tell(CONNECTORS.goOnMessage(at.app)),
  );
  // Not mine to connect, or gone: the address in the answer is all there is.
  if (!at || !board) return null;
  const connect = () => {
    remember(connection, {
      go: "sign-in",
      back: boardPath(board, { channel: m.channel, thread: m.re ?? m.id }),
    });
    navigate(accountPath(at.integration, connection));
  };
  const off = telling.busy || telling.state === "done";
  return (
    <div
      className="flex flex-col items-start gap-2 rounded-(--radius-panel) border border-border border-l-[3px] border-l-primary bg-card p-3"
      data-testid="connect-ask"
      data-status={at.status}
    >
      <p className="text-sm font-medium">
        {connected
          ? CONNECTORS.done(at.app, at.account ?? "")
          : CONNECTORS.needs(agent, at.app)}
      </p>
      <span className="flex flex-wrap gap-2">
        {connected ? null : (
          <Button
            size="sm"
            className="pointer-coarse:h-11"
            onClick={connect}
            data-testid="connect-ask-connect"
          >
            {CONNECTORS.connect}
          </Button>
        )}
        {answered ? null : connected ? (
          <Button
            size="sm"
            className="pointer-coarse:h-11"
            disabled={off}
            onClick={() => tell(CONNECTORS.goOnMessage(at.app))}
            data-testid="connect-ask-go-on"
          >
            {CONNECTORS.tellGoOn(agent)}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="pointer-coarse:h-11"
            disabled={off}
            onClick={() => tell(CONNECTORS.goWithoutMessage(at.app))}
            data-testid="connect-ask-not-now"
          >
            {CONNECTORS.notNow}
          </Button>
        )}
      </span>
    </div>
  );
}
