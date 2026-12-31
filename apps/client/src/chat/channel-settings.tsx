// src/chat/channel-settings.tsx -- one channel's settings: who can read it (a channel is
// open to the whole board until it is made private, then only the people listed), and
// the apps that post into it through a secret address.
//
// The rules are src/chat/access.ts and src/connectors/incoming.ts; the board decides what a person may
// change (a person who cannot manage the channel is told so and offered nothing). The
// list of readers is the board's grants, which only a person who manages the whole
// board may read: anyone else who manages this channel can still close and open it.
//
// This is a full page, so its two fields (a person's name, an app's name) are ordinary
// inputs and not a sheet over the keyboard.

import { useState, type FormEvent } from "react";
import { Check, Copy } from "lucide-react";

import { Button } from "@clankerlabs/common/ui";
import { Input } from "@clankerlabs/common/ui";
import { Label } from "@clankerlabs/common/ui";
import { StatePanel } from "@clankerlabs/common/ui";
import * as store from "@/chat/chat-store.ts";
import type { createAccess } from "@/chat/access.ts";
import type { createIncoming } from "@/connectors/incoming.ts";
import { applies } from "@/connectors/incoming.ts";
import { CHAT, INCOMING, SHARING } from "@/copy/index.ts";
import { ago } from "@/team/workspace.ts";
import { useChat, type ChatActions } from "@/chat/chat-provider.tsx";
import { Confirmed, Problem, useConfirm } from "../app/confirmed.tsx";
import { boardAt, useCopy } from "../app/hooks.ts";
import { Page, Screen, Section, Unread } from "../app/screen.tsx";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

/** One channel's readers, as the board's grants say (src/chat/access.ts). */
type AccessView = Awaited<ReturnType<ReturnType<typeof createAccess>["load"]>>;
type Incoming = ReturnType<typeof createIncoming>;
/** An app that posts into the channel (src/connectors/incoming.ts). */
type Hook = Awaited<ReturnType<Incoming["list"]>>[number];
/** The one just made: it carries the secret address, which is shown once. */
type MadeHook = Awaited<ReturnType<Incoming["create"]>>;

interface ReadersProps {
  actions: ChatActions;
  channel: string;
  view: AccessView;
  /** The board is asked again what stands now. */
  reload: () => void;
}

function Readers({ actions, channel, view, reload }: ReadersProps) {
  const [login, setLogin] = useState("");
  const { busy, error: problem, run } = useSubmit();
  const changed = async (call: () => Promise<unknown>) => {
    await call();
    reload();
  };

  if (!view.manage)
    return (
      <p
        className="text-sm text-muted-foreground"
        data-testid="access-not-yours"
      >
        {SHARING.notYours}
      </p>
    );
  const rule = view.rule;
  const closeIt = (
    <Confirmed
      label={SHARING.makePrivate}
      body={SHARING.makePrivateBody}
      testID="access-close"
      onConfirm={() => changed(() => actions.access.close(channel))}
    />
  );
  // A manager of this channel who may not read the board's grants: the controls, without the list.
  if (!rule) {
    return (
      <div className="flex flex-col gap-3">
        <p
          className="text-sm text-muted-foreground"
          data-testid="access-no-list"
        >
          {SHARING.noList}
        </p>
        {closeIt}
      </div>
    );
  }
  if (!rule.private) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm" data-testid="access-state">
          {SHARING.open}
        </p>
        {closeIt}
      </div>
    );
  }
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !login.trim()) return;
    if (await run(() => changed(() => actions.access.add(channel, login))))
      setLogin("");
  };
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm" data-testid="access-state">
        {SHARING.private}
      </p>
      {!rule.own && rule.pattern !== null ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid="access-inherited"
        >
          {SHARING.inherited(rule.pattern.replace(/\/$/, ""))}
        </p>
      ) : null}
      <div className="flex flex-col" data-testid="access-people">
        <h3 className="eyebrow pb-1">{SHARING.people}</h3>
        {view.people.map((p) => (
          <div
            key={p.login}
            className="flex min-h-11 items-center gap-3 border-t border-border py-1"
            data-testid={`reader-${p.login}`}
          >
            <span className="min-w-0 flex-1 truncate text-sm">
              {`@${p.login}`}
              {p.me ? (
                <span className="ml-2 text-xs text-muted-foreground">
                  {SHARING.you}
                </span>
              ) : null}
            </span>
            {!p.me && rule.own ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  run(() => changed(() => actions.access.remove(rule, p.login)))
                }
                data-testid={`reader-remove-${p.login}`}
                className="pointer-coarse:h-11"
              >
                {SHARING.remove}
              </Button>
            ) : null}
          </div>
        ))}
      </div>
      {rule.own ? (
        <>
          <form
            onSubmit={add}
            className="flex flex-col gap-1.5"
            data-testid="access-add"
          >
            <Label htmlFor="access-login">{SHARING.loginLabel}</Label>
            <span className="flex gap-2">
              <Input
                id="access-login"
                data-testid="access-login"
                value={login}
                onChange={(e) => setLogin(e.target.value)}
                placeholder={SHARING.loginPlaceholder}
                autoCapitalize="none"
                autoCorrect="off"
                className="min-w-0 flex-1"
              />
              <Button
                type="submit"
                disabled={busy || !login.trim()}
                data-testid="access-add-submit"
              >
                {SHARING.add}
              </Button>
            </span>
          </form>
          <Confirmed
            label={SHARING.makeOpen}
            body={SHARING.makeOpenBody}
            testID="access-open"
            onConfirm={() => changed(() => actions.access.open(rule))}
          />
        </>
      ) : null}
      <Problem text={problem} testID="access-problem" />
    </div>
  );
}

function Address({ url, onDone }: { url: string; onDone: () => void }) {
  const [copied, copy] = useCopy(); // where there is no clipboard the address is selectable below
  return (
    <div
      className="flex flex-col gap-2 rounded-(--radius-control) border border-primary/60 p-3"
      data-testid="hook-address"
    >
      <h3 className="text-sm font-semibold">{INCOMING.addressTitle}</h3>
      <p className="text-xs text-muted-foreground">{INCOMING.addressBody}</p>
      <code
        className="block break-all rounded-(--radius-control) bg-secondary p-2 font-mono text-xs select-all"
        data-testid="hook-url"
      >
        {url}
      </code>
      <span className="flex gap-2">
        <Button
          variant="secondary"
          onClick={() => copy(url)}
          data-testid="hook-copy"
        >
          {copied ? <Check /> : <Copy />}
          {copied ? INCOMING.copied : INCOMING.copy}
        </Button>
        <Button variant="ghost" onClick={onDone} data-testid="hook-done">
          {INCOMING.done}
        </Button>
      </span>
    </div>
  );
}

/** One app: Remove asks once more in the same place, and Cancel keeps it. */
function App({
  hook: h,
  onRemove,
}: {
  hook: Hook;
  onRemove: () => Promise<unknown>;
}) {
  const c = useConfirm(onRemove);
  return (
    <div className="flex flex-col gap-1 border-t border-border py-1">
      <div
        className="flex min-h-11 items-center gap-3"
        data-testid={`hook-${h.id}`}
      >
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm">{h.name}</span>
          <span className="truncate text-xs text-muted-foreground">
            {h.lastUsedAt
              ? INCOMING.lastUsed(ago(Date.now(), Date.parse(h.lastUsedAt)))
              : INCOMING.neverUsed}
          </span>
        </span>
        {c.open ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={c.busy}
            onClick={c.cancel}
            className="pointer-coarse:h-11"
          >
            {CHAT.cancel}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant={c.open ? "destructive" : "ghost"}
          disabled={c.busy}
          onClick={c.open ? c.confirm : c.ask}
          data-testid={`hook-remove-${h.id}`}
          className="pointer-coarse:h-11"
        >
          {c.open ? INCOMING.removeSure : INCOMING.remove}
        </Button>
      </div>
      <Problem text={c.error} testID={`hook-problem-${h.id}`} />
    </div>
  );
}

function Apps({ actions, channel }: { actions: ChatActions; channel: string }) {
  const incoming = actions.incoming;
  const read = useRead(() => incoming.list(channel), [incoming, channel]);
  const [name, setName] = useState("");
  const [made, setMade] = useState<MadeHook | null>(null); // the one just made, with its address
  const { busy, error: problem, run } = useSubmit();

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    const went = await run(async () =>
      setMade(await incoming.create(channel, name)),
    );
    if (!went) return;
    setName("");
    read.again();
  };
  const remove = async (h: Hook) => {
    await incoming.revoke(h.id);
    if (made && made.id === h.id) setMade(null);
    read.again();
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">{INCOMING.body}</p>
      {made ? <Address url={made.url} onDone={() => setMade(null)} /> : null}
      <div className="flex flex-col" data-testid="hook-list">
        {!read.data ? (
          <Unread read={read} />
        ) : !read.data.length ? (
          <p className="text-sm text-muted-foreground" data-testid="hook-none">
            {INCOMING.none}
          </p>
        ) : null}
        {(read.data || []).map((h) => (
          <App key={h.id} hook={h} onRemove={() => remove(h)} />
        ))}
      </div>
      <form
        onSubmit={add}
        className="flex flex-col gap-1.5"
        data-testid="hook-add"
      >
        <Label htmlFor="hook-name">{INCOMING.nameLabel}</Label>
        <span className="flex gap-2">
          <Input
            id="hook-name"
            data-testid="hook-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={INCOMING.namePlaceholder}
            autoCapitalize="none"
            autoCorrect="off"
            className="min-w-0 flex-1"
          />
          <Button
            type="submit"
            disabled={busy || !name.trim()}
            data-testid="hook-add-submit"
          >
            {INCOMING.add}
          </Button>
        </span>
        <p className="text-xs text-muted-foreground">{INCOMING.nameHint}</p>
      </form>
      <Problem text={problem} testID="hook-problem" />
    </div>
  );
}

export function ChannelSettings({ channel }: { channel: string }) {
  const { state, board, defaultBoard, actions } = useChat();
  const agent = store.channelAgent(channel);

  const read = useRead(
    actions && !agent ? () => actions.access.load(channel) : null,
    [actions, channel, agent],
  );
  const view = read.data;

  return (
    <Screen
      title={store.titleOf(state, channel)}
      testID="channel-settings-page"
      back={boardAt(board, { channel })}
    >
      <Page narrow>
        {agent ? (
          <StatePanel testID="access-agent" title={SHARING.agentChannel} />
        ) : view && actions ? (
          <>
            <Section title={SHARING.access} testID="sec-access">
              <Readers
                actions={actions}
                channel={channel}
                view={view}
                reload={read.again}
              />
            </Section>
            {/* The apps post to the workspace's own board and no other. */}
            <Section title={INCOMING.title} testID="sec-apps">
              {applies(board, defaultBoard) ? (
                <Apps actions={actions} channel={channel} />
              ) : (
                <p
                  className="text-sm text-muted-foreground"
                  data-testid="apps-team-only"
                >
                  {INCOMING.teamOnly}
                </p>
              )}
            </Section>
          </>
        ) : (
          <Unread read={read} />
        )}
      </Page>
    </Screen>
  );
}
