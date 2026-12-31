// src/connectors/app-made.tsx -- the way back from GitHub after a manager had it make the team's app (team-app.tsx), and on to the
// next step.

import { useEffect, useRef, useState } from "react";
import { useSearch } from "wouter";

import { StatePanel } from "@clankerlabs/common/ui";
import { CONNECTORS } from "@/copy/index.ts";
import { useApp } from "../app/app-context.tsx";
import { accountPath, remember } from "./connecting-store.ts";
import { messageOf } from "@/api/failure.ts";

/** `/account/<integration>/<connection>/app?code&state`: GitHub made the app, and it is saved. */
export function AppMade({
  integration,
  connection,
}: {
  integration: string;
  connection: string;
}) {
  const { api, navigate } = useApp();
  const query = useSearch();
  const taken = useRef(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (taken.current) return;
    taken.current = true; // the answer is good once
    const q = new URLSearchParams(query);
    api
      .appMade(
        integration,
        connection,
        q.get("code") ?? "",
        q.get("state") ?? "",
      )
      .then(
        () => {
          remember(connection, { go: "projects" });
          navigate(accountPath(integration, connection), { replace: true });
        },
        (e: unknown) => setError(messageOf(e)),
      );
  }, [api, connection, integration, navigate, query]);
  if (error === null)
    return <StatePanel busy title={CONNECTORS.saving} testID="app-made" />;
  return (
    <StatePanel
      tone="error"
      title={error}
      testID="app-made-failed"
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
