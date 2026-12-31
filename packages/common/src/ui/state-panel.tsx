import type { ReactNode } from "react";
import { LoaderCircle } from "lucide-react";

import { Button } from "./button.tsx";
import { cn } from "./utils.ts";

export interface StatePanelAction {
  label: string;
  onPress?: () => void;
  variant?:
    | "default"
    | "destructive"
    | "outline"
    | "secondary"
    | "ghost"
    | "link";
  testID?: string;
}

/**
 * A screen with nothing to show yet: loading, an error, an empty workspace. One shape, so every
 * such state reads the same.
 */
export function StatePanel({
  testID,
  busy,
  tone,
  icon,
  title,
  body,
  detail,
  actions = [],
  className,
}: {
  testID?: string;
  busy?: boolean;
  tone?: "error" | "warning";
  icon?: ReactNode;
  title?: ReactNode;
  body?: ReactNode;
  detail?: ReactNode;
  actions?: StatePanelAction[];
  className?: string;
}) {
  return (
    <div
      data-testid={testID}
      className={cn(
        "flex h-full min-h-0 flex-1 items-center justify-center p-6",
        className,
      )}
    >
      <div className="flex max-w-sm flex-col items-center gap-3 text-center">
        {busy ? (
          <LoaderCircle className="size-6 animate-spin text-muted-foreground" />
        ) : (
          icon || null
        )}
        {title ? (
          <h2
            className={cn(
              "label text-sm",
              tone === "error" && "text-destructive",
              tone === "warning" && "text-warning",
            )}
          >
            {title}
          </h2>
        ) : null}
        {body ? <p className="text-sm text-muted-foreground">{body}</p> : null}
        {detail ? (
          <p className="max-w-full rounded-(--radius-control) border border-border bg-code px-2 py-1 font-mono text-xs break-words text-muted-foreground">
            {detail}
          </p>
        ) : null}
        {actions.length ? (
          <div className="mt-2 flex flex-wrap justify-center gap-2">
            {actions.map((a) => (
              <Button
                key={a.label}
                variant={a.variant || "outline"}
                onClick={a.onPress}
                data-testid={a.testID}
              >
                {a.label}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
