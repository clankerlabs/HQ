// src/home/first-steps-view.tsx -- the first time on Home: three things to do (src/home/first-steps.ts), each ticked off once it is
// true, one open at a time: the first left, or the one the person opens. Gone after the last, or when the person puts them away; then this browser never shows them
// to them again.

import { useEffect, useState, type ReactNode } from "react";
import { Check } from "lucide-react";

import { Button, cn } from "@clankerlabs/common/ui";
import * as store from "@/chat/chat-store.ts";
import { ownAppOf } from "@/connectors/connect.ts";
import { FIRST_STEPS, SETTINGS } from "@/copy/index.ts";
import { oneOf } from "@/connectors/connectors.ts";
import { allDone, firstSteps, type StepId } from "@/home/first-steps.ts";
import { notifyState } from "@/device/notify-state.ts";
import { codeOf } from "@/api/failure.ts";
import { useApp } from "@/app/app-context.tsx";
import { OneConnector } from "@/connectors/connectors-view.tsx";
import {
  enableNotifications,
  mustInstall,
  notificationPermission,
} from "@/app/hooks.ts";
import { useAsk } from "@/chat/use-ask.ts";
import { useRead } from "@/app/use-read.ts";
import { useChat } from "../chat/chat-provider.tsx";
import { setupUrl } from "./first-run.tsx";

const FIRST = "GitHub";

function AskSomething() {
  const { tell, available } = useAsk();
  const link = setupUrl();
  if (!available)
    return (
      <>
        <p>{FIRST_STEPS.offline}</p>
        {link ? (
          <a
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            className="link-action self-start"
            data-testid="first-steps-computer"
          >
            {FIRST_STEPS.computer}
          </a>
        ) : null}
      </>
    );
  return (
    <>
      <p>{FIRST_STEPS.askBody}</p>
      <span className="flex flex-col gap-2">
        {FIRST_STEPS.examples.map((text, i) => (
          <Button
            key={text}
            variant="outline"
            className="h-auto min-h-11 justify-start py-2 text-left font-sans text-sm font-normal tracking-normal whitespace-normal normal-case"
            onClick={() => tell(text)}
            data-testid={`first-steps-example-${i}`}
          >
            {text}
          </Button>
        ))}
      </span>
    </>
  );
}

export function FirstSteps() {
  const { settings, me } = useApp();
  // Read only by who still sees them: the settings are not there until this browser's are loaded.
  return me && settings && !settings.firstSteps ? <Steps /> : null;
}

function Steps() {
  const { api, settings, remember } = useApp();
  const { state, sidebar } = useChat();
  const [chosen, setChosen] = useState<StepId | null>(null);
  const read = useRead(async () => {
    // A server with no connectors has nothing to connect, which is an answer; another failure is not.
    const name = ownAppOf(
      await api
        .link()
        .catch((e: unknown) =>
          codeOf(e) === "not_configured" ? null : Promise.reject(e),
        ),
    );
    return { name, at: name ? await api.integration(name) : null };
  }, [api]);
  const asked = sidebar.myAgents.some(
    (g) => (state.channels[store.agentChannel(g.id)]?.threads ?? 0) > 0,
  );
  const { name = null, at = null } = read.data ?? {};
  const found = at && oneOf(at.apps, FIRST);
  const connected = at
    ? !!found && found.needs.every((n) => n.connected)
    : null;
  const steps = firstSteps({
    asked,
    connected,
    notify: notifyState(
      settings?.notifications,
      notificationPermission(),
      mustInstall(),
    ),
  });
  const over = read.data !== null && allDone(steps);
  useEffect(() => {
    if (over) void remember({ firstSteps: "done" });
  }, [over, remember]);
  // Until the connectors answered, one way or the other, the list is not known.
  if (allDone(steps) || (read.data === null && !read.error)) return null;
  const left = steps.filter((s) => !s.done);
  const now = (left.find((s) => s.id === chosen) ?? left[0])?.id;
  const body: Record<StepId, () => ReactNode> = {
    ask: () => <AskSomething />,
    connect: () =>
      name && at ? (
        <OneConnector name={name} at={at} only={FIRST} onChanged={read.again} />
      ) : null,
    phone: () =>
      mustInstall() ? (
        <p>{SETTINGS.notificationsInstall}</p>
      ) : (
        <>
          <p>{FIRST_STEPS.notifyBody}</p>
          <Button
            className="self-start"
            onClick={() => enableNotifications(remember)}
            data-testid="first-steps-notify"
          >
            {FIRST_STEPS.notify}
          </Button>
        </>
      ),
  };
  const title = (id: StepId) =>
    id === "phone" && !mustInstall()
      ? FIRST_STEPS.steps.hear
      : FIRST_STEPS.steps[id];
  return (
    <section
      className="mx-4 flex flex-col gap-3 rounded-(--radius-panel) border border-border bg-card p-4"
      data-testid="first-steps"
      aria-label={FIRST_STEPS.title}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{FIRST_STEPS.title}</h2>
        <Button
          variant="ghost"
          size="sm"
          className="-mr-2 h-11"
          onClick={() => remember({ firstSteps: "done" })}
          data-testid="first-steps-hide"
        >
          {FIRST_STEPS.hide}
        </Button>
      </div>
      <ol className="flex flex-col gap-3">
        {steps.map((s, i) => (
          <li
            key={s.id}
            className="flex gap-3 text-sm text-body"
            data-testid={`first-step-${s.id}`}
            data-done={s.done}
          >
            <span
              className={cn(
                "flex size-6 shrink-0 items-center justify-center rounded-(--radius-pill) border font-mono text-xs",
                s.done ? "border-success text-success" : "border-border",
              )}
            >
              {s.done ? (
                <Check className="size-3.5" aria-label={FIRST_STEPS.done} />
              ) : (
                i + 1
              )}
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              {s.done || s.id === now ? (
                <span
                  className={cn(
                    "pt-0.5 font-medium",
                    s.done && "text-subtle-foreground",
                  )}
                >
                  {title(s.id)}
                </span>
              ) : (
                <button
                  type="button"
                  className="-my-2.5 flex min-h-11 items-center text-left font-medium hover:text-foreground"
                  onClick={() => setChosen(s.id)}
                  data-testid={`first-step-open-${s.id}`}
                >
                  {title(s.id)}
                </button>
              )}
              {s.id === now ? body[s.id]() : null}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
