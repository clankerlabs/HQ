// src/connectors/account-return.tsx -- where a service sends the browser back to after the person signed in there.

import { useEffect, useRef, useState } from "react";
import { useSearch } from "wouter";

import { StatePanel } from "@clankerlabs/common/ui";
import { CONNECTORS } from "@/copy/index.ts";
import { youPath } from "@/app/places.ts";
import { useApp } from "../app/app-context.tsx";
import { accountPath } from "./connecting-store.ts";
import { messageOf } from "@/api/failure.ts";

/** `/account/return?<the service's answer>`: taken once, then the connection's own address says how it went. */
export function AccountReturn() {
  const { api, navigate } = useApp();
  const query = useSearch();
  const taken = useRef(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (taken.current) return;
    taken.current = true; // the answer is good once
    api.signInReturned(query).then(
      ({ ended, integration, connection }) =>
        navigate(
          integration
            ? `${accountPath(integration, connection)}${ended === "connected" ? "" : `?ended=${ended}`}`
            : youPath("connectors"),
          { replace: true },
        ),
      (e: unknown) => setError(messageOf(e)),
    );
  }, [api, navigate, query]);
  if (error === null)
    return (
      <StatePanel
        busy
        title={CONNECTORS.returning}
        testID="account-returning"
      />
    );
  return (
    <StatePanel
      tone="error"
      title={error}
      testID="account-return-failed"
      actions={[
        {
          label: CONNECTORS.toList,
          onPress: () => navigate(youPath("connectors"), { replace: true }),
        },
      ]}
    />
  );
}
