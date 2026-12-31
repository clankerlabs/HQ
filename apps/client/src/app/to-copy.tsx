// src/app/to-copy.tsx -- something a person takes to a page of a service's: shown whole, and copied with a tap.

import { Check, Copy } from "lucide-react";

import { Button } from "@clankerlabs/common/ui";
import { CONNECTORS } from "@/copy/index.ts";
import { useCopy } from "./hooks.ts";

export function ToCopy({
  title,
  value,
  testID,
}: {
  title: string;
  value: string;
  testID: string;
}) {
  const [copied, copy] = useCopy(); // where there is no clipboard it is selectable
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-medium">{title}</span>
      <code
        className="block break-all rounded-(--radius-control) bg-secondary p-2 font-mono text-xs select-all"
        data-testid={testID}
      >
        {value}
      </code>
      <Button
        type="button"
        variant="secondary"
        className="self-start"
        onClick={() => copy(value)}
      >
        {copied ? <Check /> : <Copy />}
        {copied ? CONNECTORS.copied : CONNECTORS.copy}
      </Button>
    </div>
  );
}
