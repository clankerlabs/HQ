// src/chat/channel-settings.tsx -- one channel's settings: who can use it (a channel is open to
// the whole board until it is made read only, then the people listed write, or private, then only they read), and
// the apps that post into it through a secret address.
//
// The rules are src/chat/access.ts and src/connectors/incoming.ts; the board decides what a person may
// change (a person who cannot manage the channel is told so and offered nothing). The
// list of people is the board's grants, which only a person who manages the whole
// board may read: anyone else who manages this channel can still keep it to some people.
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
import { CHAT, INCOMING, SHARED, SHARING } from "@/copy/index.ts";
import { ago } from "@/team/workspace.ts";
import { useChat, type ChatActions } from "@/chat/chat-provider.tsx";
import { Confirmed, Problem, useConfirm } from "../app/confirmed.tsx";
import { boardAt, useCopy } from "../app/hooks.ts";
import { Page, Screen, Section, Unread } from "../app/screen.tsx";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

/** One channel's people, as the board's grants say (src/chat/access.ts). */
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
  const use = rule?.use ?? "open";
  // What it can be made instead. A channel whose people are set in its parent is changed there.
  const choices =
    rule && !rule.own && use !== "open" ? null : (
      <div className="flex flex-wrap gap-2">
        {use === "read_only" ? null : (
          <Confirmed
            label={SHARING.makeReadOnly}
            body={SHARING.makeReadOnlyBody}
            testID="access-read-only"
            onConfirm={() =>
              changed(() => actions.access.keep(channel, "read_only", rule))
            }
          />
        )}
        {use === "private" ? null : (
          <Confirmed
            label={SHARING.makePrivate}
            body={SHARING.makePrivateBody}
            testID="access-close"
            onConfirm={() =>
              changed(() => actions.access.keep(channel, "private", rule))
            }
          />
        )}
        {rule && use !== "open" ? (
          <Confirmed
            label={SHARING.makeOpen}
            body={SHARING.makeOpenBody}
            testID="access-open"
            onConfirm={() => changed(() => actions.access.open(rule))}
          />
        ) : null}
      </div>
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
        {choices}
      </div>
    );
  }
  if (use === "open") {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm" data-testid="access-state">
          {SHARING.open}
        </p>
        {choices}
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
        {use === "private" ? SHARING.private : SHARING.readOnly}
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
      ) : null}
      {choices}
      <Problem text={problem} testID="access-problem" />
    </div>
  );
}

/** One company that uses this channel from its own HQ: a link for it, or who it is and Stop. */
function Partner({
  actions,
  channel,
  manage,
}: {
  actions: ChatActions;
  channel: string;
  manage: boolean;
}) {
  const share = useChat().state.shares.find((s) => s.channel === channel);
  const [partner, setPartner] = useState("");
  const [write, setWrite] = useState(true);
  const [link, setLink] = useState<string | null>(null);
  const { busy, error, run } = useSubmit();
  if (share)
    return (
      <div className="flex flex-col gap-3">
        {link ? (
          <Address
            url={link}
            words={SHARED}
            onDone={() => setLink(null)}
            testID="share"
          />
        ) : null}
        <p className="text-sm" data-testid="share-state">
          {share.state === "invited"
            ? SHARED.waiting(share.partner)
            : share.write
              ? SHARED.writes(share.partner)
              : SHARED.reads(share.partner)}
        </p>
        {manage ? (
          <Confirmed
            label={SHARED.stop}
            body={SHARED.stopBody(share.partner)}
            testID="share-stop"
            onConfirm={async () => {
              await actions.stopShare(share.id);
              setLink(null);
            }}
          />
        ) : null}
      </div>
    );
  if (!manage)
    return <p className="text-sm text-muted-foreground">{SHARED.notYours}</p>;
  const make = async (e: FormEvent) => {
    e.preventDefault();
    await run(async () =>
      setLink(await actions.share({ channel, partner, write })),
    );
  };
  return (
    <form
      onSubmit={make}
      className="flex flex-col gap-4"
      data-testid="share-form"
    >
      <p className="text-sm text-muted-foreground">{SHARED.body}</p>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="share-partner">{SHARED.companyLabel}</Label>
        <Input
          id="share-partner"
          data-testid="share-partner"
          value={partner}
          onChange={(e) => setPartner(e.target.value)}
          placeholder={SHARED.companyPlaceholder}
          autoCorrect="off"
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="share-write">{SHARED.theyCan}</Label>
        <select
          id="share-write"
          data-testid="share-write"
          value={write ? "write" : "read"}
          onChange={(e) => setWrite(e.target.value === "write")}
          className="h-11 w-full rounded-(--radius-control) border border-input bg-background px-3 text-sm"
        >
          <option value="write">{SHARED.readAndWrite}</option>
          <option value="read">{SHARED.onlyRead}</option>
        </select>
      </div>
      <Button
        type="submit"
        disabled={busy || !partner.trim()}
        data-testid="share-make"
        className="self-start"
      >
        {SHARED.make}
      </Button>
      <Problem text={error} testID="share-problem" />
    </form>
  );
}

/** An address that is shown once. */
function Address({
  url,
  words,
  onDone,
  testID,
}: {
  url: string;
  words: { linkTitle: string; linkBody: string; copy: string };
  onDone: () => void;
  testID: string;
}) {
  const [copied, copy] = useCopy(); // where there is no clipboard the address is selectable below
  return (
    <div
      className="flex flex-col gap-2 rounded-(--radius-control) border border-primary/60 p-3"
      data-testid={`${testID}-address`}
    >
      <h3 className="text-sm font-semibold">{words.linkTitle}</h3>
      <p className="text-xs text-muted-foreground">{words.linkBody}</p>
      <code
        className="block break-all rounded-(--radius-control) bg-secondary p-2 font-mono text-xs select-all"
        data-testid={`${testID}-url`}
      >
        {url}
      </code>
      <span className="flex gap-2">
        <Button
          variant="secondary"
          onClick={() => copy(url)}
          data-testid={`${testID}-copy`}
        >
          {copied ? <Check /> : <Copy />}
          {copied ? INCOMING.copied : words.copy}
        </Button>
        <Button variant="ghost" onClick={onDone} data-testid={`${testID}-done`}>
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
      {made ? (
        <Address
          url={made.url}
          words={INCOMING}
          onDone={() => setMade(null)}
          testID="hook"
        />
      ) : null}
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
            <Section title={SHARED.title} testID="sec-shared">
              <Partner
                actions={actions}
                channel={channel}
                manage={view.manage}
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
