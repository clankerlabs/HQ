// A row of choices where exactly one is on: the appearance, what a pod's dev
// URL shows, who may use a connector. The one that is on is set apart in grey:
// the accent is kept for what to do next.
// An option may carry an `icon`, be `disabled`, or be `busy` (a switch on its
// way); `grid` spreads the options evenly across the width.

import type { ComponentType } from "react";

import { cn } from "./utils.ts";

export interface SegmentedOption<V extends string = string> {
  value: V;
  label: string;
  icon?: ComponentType<{ className?: string }>;
  disabled?: boolean;
  busy?: boolean;
  title?: string;
  testID?: string;
}

export function Segmented<V extends string = string>({
  options,
  value,
  onChange,
  label,
  testID,
  grid = false,
  disabled = false,
}: {
  options: SegmentedOption<V>[];
  value: V;
  onChange: (value: V) => void;
  label?: string;
  testID?: string;
  grid?: boolean;
  disabled?: boolean;
}) {
  return (
    <div
      className={cn(
        "overflow-hidden rounded-(--radius-control) border border-border",
        grid ? "grid" : "flex flex-wrap self-start",
      )}
      style={
        grid
          ? {
              gridTemplateColumns: `repeat(${Math.min(options.length, 4)}, minmax(0, 1fr))`,
            }
          : undefined
      }
      role="radiogroup"
      aria-label={label}
      data-testid={testID}
    >
      {options.map((o) => {
        const on = value === o.value;
        const Icon = o.icon;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={disabled || o.disabled}
            title={o.title}
            data-testid={
              testID ? `${testID}-${o.testID || o.value}` : undefined
            }
            onClick={() => onChange(o.value)}
            className={cn(
              "flex items-center justify-center gap-1.5 truncate border-r border-border label py-2.5 transition-colors last:border-r-0 disabled:opacity-50",
              // Four across a phone: the words need the room the padding takes.
              grid && options.length > 3 ? "px-1 tracking-tight" : "px-3",
              Icon && "flex-col",
              on
                ? "bg-secondary text-foreground"
                : o.busy
                  ? "bg-warning/20 text-warning"
                  : "text-muted-foreground hover:bg-accent",
            )}
          >
            {Icon ? <Icon className="size-4" /> : null}
            {o.busy ? `${o.label} …` : o.label}
          </button>
        );
      })}
    </div>
  );
}
