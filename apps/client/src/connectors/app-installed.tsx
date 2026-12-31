// src/connectors/app-installed.tsx -- the way back from GitHub once the team's app (team-app.tsx) was given its projects.

import { useEffect, useRef, useState } from "react";
import { useSearch } from "wouter";

import { StatePanel } from "@clankerlabs/common/ui";
import { CONNECTORS } from "@/copy/index.ts";
import { youPath } from "@/app/places.ts";
import { useApp } from "../app/app-context.tsx";
import { accountPath, remember } from "./connecting-store.ts";
import { messageOf } from "@/api/failure.ts";

/**
 * `/account/installed?state=<integration>/<connection>&setup_action=...`: that is kept, and the person goes on to the next
 * step. `setup_action=request`: they may not give it projects there, so an owner was asked, and the step stays open.
 */
export function AppInstalled() {
  const { api, navigate } = useApp();
  const q = new URLSearchParams(useSearch());
  const [, integration = "", connection = ""] =
    /^([\w-]+)\/([\w.~-]+)$/.exec(q.get("state") ?? "") ?? [];
  const requested = q.get("setup_action") === "request";
  const taken = useRef(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (taken.current) return;
    taken.current = true;
    if (!connection) return navigate(youPath("connectors"), { replace: true });
    const on = () =>
      navigate(accountPath(integration, connection), { replace: true });
    if (requested) {
      remember(connection, { requested: true });
      return on();
    }
    api.appInstalled(integration, connection).then(
      () => {
        remember(connection, { go: "sign-in", requested: false });
        on();
      },
      (e: unknown) => setError(messageOf(e)),
    );
    return undefined;
  }, [api, connection, integration, navigate, requested]);
  if (error === null)
    return <StatePanel busy title={CONNECTORS.saving} testID="app-installed" />;
  return (
    <StatePanel
      tone="error"
      title={error}
      testID="app-installed-failed"
      actions={[
        {
          label: CONNECTORS.goBack,
          onPress: () =>
            navigate(accountPath(integration, connection), { replace: true }),
        },
      ]}
    />
  );
}
