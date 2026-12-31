// src/connectors/accounts-of.tsx -- the accounts a connector uses, each with the two things to do about it: sign in again, and
// Disconnect, which is only ever beside one account and says what goes and what stays.

import { Button } from "@clankerlabs/common/ui";
import type { IntegrationApp } from "@/api/answers.ts";
import { CONNECTORS } from "@/copy/index.ts";
import { useApp } from "../app/app-context.tsx";
import { Confirmed, Problem } from "../app/confirmed.tsx";
import { useConnect } from "./connecting-store.ts";

export function AccountsOf({
  name,
  app,
  canManage,
  onChanged,
}: {
  name: string;
  app: IntegrationApp;
  canManage: boolean;
  onChanged: () => void;
}) {
  const { api } = useApp();
  const connecting = useConnect(name);
  const shared = app.needs.some((n) => n.shared);
  const may = canManage || !shared;
  const need = app.needs.find((n) => n.connected);
  return (
    <>
      {app.accounts.map((account) => (
        <div
          key={account.id}
          className="flex flex-col gap-3"
          data-testid={`account-${account.id}`}
        >
          <span className="text-sm break-words">
            {CONNECTORS.connectedAs(account.label)}
          </span>
          {may ? (
            <>
              <span className="flex flex-wrap items-start gap-2">
                {need ? (
                  <Button
                    variant="outline"
                    disabled={connecting.busy}
                    onClick={() => connecting.connect(app.id, need.requirement)}
                    data-testid={`account-renew-${account.id}`}
                  >
                    {connecting.busy
                      ? CONNECTORS.opening
                      : CONNECTORS.signInAgain}
                  </Button>
                ) : null}
                <Confirmed
                  variant="outline"
                  label={CONNECTORS.disconnect}
                  body={
                    shared
                      ? CONNECTORS.disconnectShared(app.name)
                      : CONNECTORS.disconnectOwn(app.name)
                  }
                  testID={`account-remove-${account.id}`}
                  onConfirm={async () => {
                    await api.removeAccount(name, account.id);
                    onChanged();
                  }}
                />
              </span>
              {need ? (
                <span className="text-xs text-subtle-foreground">
                  {CONNECTORS.signInAgainBody}
                </span>
              ) : null}
              <Problem
                text={connecting.error}
                testID={`account-renew-problem-${account.id}`}
              />
            </>
          ) : null}
        </div>
      ))}
    </>
  );
}
