// src/team/channel-select.tsx -- which channel new tasks start in.

import { Label } from "@clankerlabs/common/ui";
import { TASKS } from "@/copy/index.ts";

export function ChannelSelect({
  id,
  channels,
  value,
  onChange,
}: {
  id: string;
  channels: readonly string[];
  value: string;
  onChange: (channel: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{TASKS.channelLabel}</Label>
      <select
        id={id}
        data-testid={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-11 w-full rounded-(--radius-control) border border-input bg-background px-3 text-sm"
      >
        {channels.map((c) => (
          <option key={c} value={c}>{`#${c}`}</option>
        ))}
      </select>
    </div>
  );
}
